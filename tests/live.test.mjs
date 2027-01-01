// SPDX-License-Identifier: GPL-3.0-or-later
// The person's own game in a match over sound, against a scripted station.
import test from "node:test";
import assert from "node:assert/strict";
import quads from "../site/src/games/quads/index.js";
import trios from "../site/src/games/trios/index.js";
import updraft from "../site/src/games/updraft/index.js";
import { PHASE, readNet } from "../site/src/games/shared/versus.js";
import { makeLiveMatch } from "../site/src/session/live.js";

const START = 480000;

function fakeStation() {
  const listeners = {};
  const station = {
    time: 0,
    state: { phase: "countdown", matchNumber: 4, result: null, unsure: false },
    context: { state: "running" },
    readNet: null,
    now: () => station.time,
    on(type, callback) {
      (listeners[type] ??= new Set()).add(callback);
      return () => listeners[type].delete(callback);
    },
    emit: (type, message) => listeners[type]?.forEach((callback) => callback({ type, ...message })),
  };
  return station;
}

function open(game = quads, self = 1) {
  const station = fakeStation();
  const match = makeLiveMatch({ game, station, match: { matchNumber: 4, seed: 99, self, roster: [0, 1, 2], startAt: START } });
  const run = () => {
    const due = match.due();
    for (let i = 0; i < due; i++) match.tick({});
    return due;
  };
  return { station, match, run };
}

test("the match clock says how many ticks are due, through shifts and stalls", () => {
  for (const game of [quads, trios, updraft]) {
    const { station, match, run } = open(game);
    station.time = START - 48000;
    assert.equal(run(), 0);
    assert.equal(match.startsIn(), 1);
    station.time = START;
    assert.equal(run(), 1);
    station.time = START + 48000;
    assert.equal(run(), 60);

    station.emit("clock", { startAt: START + 480 }); // 10 ms later: nothing to do, and nothing undone
    assert.equal(run(), 0);
    station.emit("clock", { startAt: START });
    assert.equal(run(), 0);
    station.emit("clock", { startAt: START - 480 });
    assert.ok(run() <= 1);

    station.time = START + 11 * 48000;
    assert.equal(run(), 600, "a stalled phone is owed every tick");
    assert.equal(match.state.tick, 661);
  }
});

test("frames reach the game, and the station can read its state", () => {
  const { station, match, run } = open();
  const other = quads.create({ seed: 99, self: 2, roster: [0, 1, 2] });
  other.height = 7;
  station.emit("heard", { sender: 2, phase: PHASE.playing, bits: readNet(other), at: 0 });
  assert.equal(match.state.peers[2].height, 7);

  station.time = START + 48000;
  run();
  const sent = station.readNet();
  assert.equal(sent.phase, PHASE.playing);
  assert.ok(Number.isInteger(sent.bits) && sent.bits >= 0 && sent.bits < 2 ** 24);
  match.close();
  assert.equal(station.readNet, null);
  station.emit("heard", { sender: 2, phase: PHASE.lost, bits: 5 });
  assert.equal(match.state.peers[2].phase, PHASE.playing, "a closed match hears nothing");
});

test("a player who falls silent is out from that time on the match clock, and may come back", () => {
  const { station, match, run } = open();
  station.time = START + 48000 * 12.34;
  run();
  station.emit("lost", { player: 0 });
  const peer = match.state.peers[0];
  assert.deepEqual([peer.phase, peer.lostAt, peer.lostTo, peer.badges], [PHASE.left, 123, 7, 0]);
  assert.equal(quads.status(match.state).opponentsLeft, 1);
  station.emit("heard", { sender: 0, phase: PHASE.playing, bits: 0 });
  assert.equal(quads.status(match.state).opponentsLeft, 2);
});

test("the result is the session's, for this match only", () => {
  const { station, match } = open();
  Object.assign(station.state, { phase: "arming", matchNumber: 3, result: { winner: 0, final: true, order: [0, 1, 2] } });
  assert.equal(match.result(), null, "an earlier match's");

  // Until it is final the session is still in the match, and may take it back.
  Object.assign(station.state, { phase: "match", matchNumber: 4, result: { winner: 2, final: false, order: [2, 1, 0] } });
  assert.deepEqual(match.result(), { winner: 2, place: 2, of: 3, draw: false, final: false });
  station.state.result = null;
  assert.equal(match.result(), null);

  Object.assign(station.state, { phase: "result", result: { winner: 2, final: true, order: [2, 1, 0] } });
  assert.equal(match.result().final, true);
  station.state.phase = "lobby";
  assert.equal(match.gone(), false);
});

test("a match is given up only once the session has left it", () => {
  const { station, match } = open();
  station.state.phase = "lobby"; // the state from before the message that started the match
  assert.equal(match.gone(), false);
  station.state.phase = "match";
  assert.equal(match.gone(), false);
  station.state.phase = "lobby";
  assert.equal(match.gone(), true);

  const other = open();
  other.station.state.phase = "ended";
  assert.equal(other.match.gone(), true);
});

test("the link's troubles are put into words", () => {
  const { station, match } = open();
  station.state.players = [{ self: true, lost: false }, { self: false, lost: false }];
  assert.equal(match.notice(), "");
  station.state.players = [{ self: true, lost: false }, { self: false, lost: true }];
  assert.match(match.notice(), /Searching/);
  station.state.players[1].lost = false;
  assert.equal(match.notice(), "");
  station.state.unsure = true;
  assert.match(match.notice(), /Searching/);
  station.context.state = "suspended";
  assert.match(match.notice(), /Tap/);
});
