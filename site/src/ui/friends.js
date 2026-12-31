// SPDX-License-Identifier: GPL-3.0-or-later
// Playing with friends: starting or joining a session, the lobby, and its matches (architecture section 7).

import { PROFILES } from "../phy/profiles.js";
import { AUDIO_PATHS, supportedPaths } from "../audio/paths.js";
import { EVENT_CODES } from "../diag/events.js";
import { MatchLog } from "../diag/match-log.js";
import { TARGET_SNR_DB } from "../session/level.js";
import { openStation as openRealStation } from "../session/client.js";
import { makeLiveMatch } from "../session/live.js";
import { aimKey } from "../games/shared/view.js";
import { makeConnection } from "./connection.js";
import { GAMES, SETTINGS, load, rankOf, save, statsOf } from "./menu.js";
import { play } from "./play.js";
import { keepAwake } from "./wakelock.js";

const GOOD_MARGIN_DB = 6;

/** What is going on in each phase, and about how long it takes in seconds, for the progress bar. */
const STEPS = {
  opening: ["Asking for the microphone…", 2],
  idle: ["Starting…", 2],
  calibrating: ["Checking this phone's speaker and microphone…", 3],
  checking: ["Listening for other groups nearby…", 6],
  searching: ["Listening for the host. Keep this phone close to theirs.", 5],
  joining: ["Found a game. Joining takes 5 to 25 seconds…", 15],
  arming: ["Starting: checking that everyone is there…", 2],
  countdown: ["Get ready!", 5],
  result: ["Working out the result…", 3],
};

const ENDINGS = {
  "host-left": "The host left, so the game is over.",
  "host-lost": "The host can no longer be heard.",
  timeout: "No answer (L02). Move closer to the host and try again.",
  full: "That game is full: 6 players at most.",
  version: "The phones have different versions of this site (S05). Reload each one while online, then try again.",
  "in-match": "They are in a match. Try again when it ends.",
  "lost-touch": "Lost touch with the others. Move closer together, then start again.",
  crashed: `${EVENT_CODES.S06.title} (S06). ${EVENT_CODES.S06.hint}`,
  "no-sound": `This phone cannot hear its own sound (A07). ${EVENT_CODES.A07.hint}`,
};

/** Events worth telling a player in the lobby. */
const PROBLEMS = new Set(["A05", "A06", "A09", "A10", "P03", "L03", "L06", "G01", "G02"]);
const PROBLEM_MS = 15000;
/** A match sends nothing that tells a new phone of it. */
const SEARCH_HINT_MS = 10000;

const nameOf = ({ id }) => `Player ${id + 1}`;
const list = (players) => players.map(nameOf).join(", ");
const element = (tag, properties, ...children) => {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
};

/** How well two phones hear each other, from 0 (not at all) to 3, and in words. */
export function linkOf(player, profile) {
  if (player.lost) return [0, "Not answering"];
  const heard = [player.snrDb, player.heardAtDb].filter((db) => db !== null);
  if (!heard.length) return [0, "Not heard yet"];
  const over = Math.min(...heard) - (TARGET_SNR_DB[profile] ?? TARGET_SNR_DB.E);
  if (over >= GOOD_MARGIN_DB) return [3, "Good link"];
  return over >= 0 ? [2, "Fair link"] : [1, "Weak link: come closer"];
}

function playerRow(player, profile) {
  const who = [nameOf(player), player.self && "you", player.host && "host"].filter(Boolean).join(" · ");
  const row = element("li", {}, element("strong", { textContent: who }),
    element("span", { textContent: player.ready ? "✓ Ready" : "Not ready" }));
  if (player.self) return row;
  const [level, words] = linkOf(player, profile);
  const bars = element("span", { className: "bars" },
    ...[1, 2, 3].map((n) => element("i", { className: n <= level ? "on" : "" })));
  bars.setAttribute("aria-hidden", "true");
  row.append(element("span", { className: "link" }, bars, words));
  return row;
}

/** What the play screen shows when a match over sound ends. */
export function describeMatch(game, match) {
  const result = match.result();
  if (!result) return { title: "Match over", lines: ["The match broke off before it had a result."], main: "Continue", quit: "Leave" };
  const { winner, place, of, draw, final } = result;
  const title = winner === "none" ? "No winner" : draw ? "A draw" : place === 1 ? "You won" : `You came ${rankOf(place)} of ${of}`;
  return {
    title,
    lines: [...(winner === "none" ? ["The phones could no longer hear each other."] : []), ...(typeof winner === "number" && winner !== match.self ? [`Player ${winner + 1} won`] : []), ...statsOf(game, match.state),
      ...(final ? [] : ["Not final yet: waiting to hear from everyone."])],
    quit: "Leave",
    wait: !final,
  };
}

/**
 * Connects the "Play with friends" panel.
 * @param {{openStation?: typeof openRealStation}} [options] replaceable for tests
 */
export function startFriends({ openStation = openRealStation } = {}) {
  const $ = (id) => document.getElementById(id);
  const menu = $("menu");
  const view = $("friends");

  let session = null; // {station, lock, awake, listening} once audio is open
  let opening = null; // the station that is on its way until then
  let farewell = ""; // what an old station is doing that still has the audio; there must not be two
  let attempt = 0; // makes a late answer from an abandoned start harmless
  let screen = "closed"; // closed, choose, live, error
  let action = null; // how the session was started, to try again
  let error = "";
  let problem = { text: "", until: 0 };
  let playing = false;
  let wantReady = false;
  let asking = false;
  let phaseSince = [null, 0];
  let listed = "";
  let timer = 0;

  const paths = supportedPaths().filter((id) => id !== 3);
  $("friends-path").append(...paths.map((id) => new Option(AUDIO_PATHS[id].name, id)));
  const stored = load(SETTINGS);
  $("friends-profile").value = PROFILES[stored.profile] ? stored.profile : 3;
  $("friends-path").value = paths.includes(stored.path) ? stored.path : 0;
  for (const id of ["friends-profile", "friends-path"]) {
    $(id).addEventListener("change", () => save(SETTINGS, { profile: Number($("friends-profile").value), path: Number($("friends-path").value) }));
  }
  const gameById = (id) => GAMES.find((game) => game.id === id);
  const log = new MatchLog({ nameOf: (id) => gameById(id)?.name ?? `Game ${id}` });
  const connection = makeConnection({
    log,
    barsOf: ({ players, profile }) => players.filter((p) => !p.self).reduce((least, p) => Math.min(least, linkOf(p, profile)[0]), players.length > 1 ? 3 : 0),
  });
  $("friends-game").append(...GAMES.map((game) => new Option(game.name, game.id)));
  $("friends-games").append(...GAMES.map((game) => {
    const button = element("button", { className: "wide", textContent: game.name });
    button.addEventListener("click", () => begin({ type: "host", gameId: game.id }));
    return button;
  }));
  const openers = [$("friends-host"), $("friends-join"), $("friends-retry"), ...$("friends-games").children];

  function render() {
    if (screen === "closed") return;
    const state = session?.station.state;
    const phase = screen !== "live" ? screen : state?.phase ?? "opening";
    if (phase !== phaseSince[0]) phaseSince = [phase, performance.now()];
    const lobby = ["lobby", "arming", "countdown", "match", "result"].includes(phase);

    let status = STEPS[phase]?.[0] ?? "";
    if (phase === "choose") status = "You will be the host.";
    if (phase === "error") status = error;
    if (phase === "found") status = "Another group is playing nearby (L01). Join them, or start your own?";
    if (phase === "searching" && performance.now() - phaseSince[1] > SEARCH_HINT_MS) {
      status = "No host heard yet. If they are already playing, wait here until their match ends. Otherwise move closer.";
    }
    if (phase === "lobby") status = waiting(state);
    if (phase === "match") status = "The match is still going.";
    if (lobby && state.unsure) status = "Lost touch with the group. Searching…";

    // Set only on change, so that it is announced once.
    if ($("friends-status").textContent !== status) $("friends-status").textContent = status;
    $("friends-count").textContent = phase === "countdown" ? state.countdown ?? "" : "";
    $("friends-count").hidden = !$("friends-count").textContent;
    $("friends-progress").hidden = !STEPS[phase];
    $("friends-choose").hidden = phase !== "choose" || asking;
    $("friends-found").hidden = phase !== "found" || asking;
    $("friends-found-code").textContent = phase === "found" ? state.code : "";
    $("friends-retry").hidden = phase !== "error";
    $("friends-lobby").hidden = !lobby || asking;
    $("friends-connection").hidden = asking || !["lobby", "error"].includes(phase);
    $("friends-advice").hidden = asking || phase === "error";
    $("friends-autolock").hidden = !session || session.awake;
    $("friends-ask").hidden = !asking;
    $("friends-leave").hidden = asking;
    $("friends-leave").textContent = session || phase === "opening" ? "Leave" : "Back to menu";
    $("friends-resume").hidden = !session || session.station.context.state === "running";
    if (lobby) renderLobby(state);
  }

  /** What the lobby is waiting for. */
  function waiting({ players, missing, result }) {
    const me = players.find((p) => p.self);
    if (missing.length && !me?.ready) {
      return `Could not start: ${list(missing.map((id) => ({ id })))} did not answer. Move closer, then tap Ready again.`;
    }
    const last = !result || me?.ready ? "" : typeof result.winner === "number" ? `Player ${result.winner + 1} won. ` : "";
    if (players.length < 2) return "Waiting for friends. They tap Join on their phones.";
    if (!me?.ready) return `${last}Tap Ready when you are.`;
    const others = players.filter((p) => !p.ready);
    return others.length ? `Waiting for ${list(others)}.` : "Everyone is ready. Starting…";
  }

  function renderLobby(state) {
    const me = state.players.find((p) => p.self);
    $("friends-code").textContent = state.code;
    // Rebuilt only on change, so that a screen reader can stay on it.
    const rows = JSON.stringify([state.players, state.profile]);
    if (rows !== listed) {
      listed = rows;
      $("friends-players").replaceChildren(...state.players.map((player) => playerRow(player, state.profile)));
    }
    const ready = $("friends-ready");
    ready.disabled = state.phase !== "lobby";
    ready.textContent = me?.ready ? "✓ Ready (tap to undo)" : "Ready";
    ready.setAttribute("aria-pressed", String(Boolean(me?.ready)));
    const select = $("friends-game");
    select.value = state.gameId;
    select.disabled = !state.isHost || state.phase !== "lobby";
    const weak = state.tooWeak ? "The others hear you weakly. Move closer; if that is not enough, turn the media volume up one step (P03)." : "";
    const note = weak || (performance.now() < problem.until ? problem.text : "");
    if ($("friends-problem").textContent !== note) $("friends-problem").textContent = note;
  }

  function tickProgress() {
    const step = STEPS[phaseSince[0]];
    if (step) $("friends-progress").value = Math.min(0.95, (performance.now() - phaseSince[1]) / 1000 / step[1]);
    render();
  }

  function open(next) {
    screen = next;
    asking = false;
    error = "";
    if (view.hidden) {
      menu.hidden = true;
      view.hidden = false;
      window.scrollTo(0, 0);
      history.pushState({ friends: true }, "");
      timer = setInterval(tickProgress, 250);
    }
    render();
    $("friends-status").focus({ preventScroll: true });
  }

  function endSession() {
    attempt++;
    const old = session;
    session = null;
    // Nothing more from it may arrive here: it goes on for a moment, to say that it leaves.
    old?.listening.forEach((stop) => stop());
    old?.lock.then((lock) => lock.release());
    if (old || opening) finishInBackground(old ? "Telling the others that you left…" : "Closing the microphone…", Promise.resolve(old?.station ?? opening).then((station) => station.close()));
    opening = null;
    wantReady = false;
    listed = "";
    problem = { text: "", until: 0 };
  }

  /** The old session takes a few seconds to tell the others. Only a tap can open audio, so the next has to wait for one. */
  async function finishInBackground(words, closing) {
    farewell = words;
    showFarewell();
    await closing.catch(() => {});
    farewell = "";
    showFarewell();
  }

  function showFarewell() {
    for (const button of openers) button.disabled = farewell !== "";
    $("friends-farewell").textContent = farewell;
  }

  function close() {
    endSession();
    clearInterval(timer);
    screen = "closed";
    view.hidden = true;
    menu.hidden = false;
    if (history.state?.friends) history.back();
  }

  function fail(message) {
    endSession();
    error = message;
    screen = "error";
    render();
  }

  /** Opens audio and sends the first message. Must be called straight from a tap. */
  async function begin(message) {
    if (farewell) return;
    action = message;
    const mine = attempt;
    const profileId = Number($("friends-profile").value);
    // Nothing may be awaited before this.
    opening = openStation({ path: Number($("friends-path").value), onEvent: note });
    open("live");
    let station;
    try {
      station = await opening;
    } catch (failure) {
      if (mine !== attempt) return;
      opening = null;
      const known = EVENT_CODES[failure.code];
      log.event(failure);
      return fail(known ? `${known.title} (${failure.code}). ${known.hint}` : `Could not start: ${failure.message}`);
    }
    if (mine !== attempt) return; // left meanwhile, and closed there
    opening = null;
    const listening = [
      connection.follow(station), // first, so that it still sees how a session ends
      station.on("state", ({ state }) => follow(state)),
      station.on("match", (match) => runMatch(station, match)),
      station.on("audio-lost", () => {
        // A suspended context can be resumed by a tap; a lost microphone cannot.
        if (["running", "closed"].includes(station.context.state)) fail("The microphone or speaker was lost (A05). Start again.");
        else note({ code: "A05" });
      }),
    ];
    const opened = { station, lock: keepAwake(), awake: true, listening };
    session = opened;
    opened.lock.then((lock) => { opened.awake = lock.held(); });
    station.send(message.type === "host" ? { ...message, profileId } : message);
    render();
  }

  function note({ code, detail }) {
    log.event({ code, detail });
    if (!PROBLEMS.has(code)) return;
    problem = { text: `${EVENT_CODES[code].title} (${code}). ${EVENT_CODES[code].hint}`, until: performance.now() + PROBLEM_MS };
  }

  function follow(state) {
    if (state.phase === "ended" && !playing) return state.ended === "left" ? close() : fail(ENDINGS[state.ended] ?? "The game is over.");
    if (wantReady && state.phase === "lobby") {
      wantReady = false;
      session.station.send({ type: "ready", ready: true });
    }
    render();
  }

  async function runMatch(station, message) {
    if (playing) return;
    const game = gameById(message.gameId);
    if (!game) return fail(ENDINGS.version);
    const match = makeLiveMatch({ game, station, match: message });
    playing = true;
    connection.close();
    asking = false;
    problem = { text: "", until: 0 };
    view.hidden = true;
    const how = await play({ game, match, stage: $("stage"), aimKey, details: connection, sound: () => $("sound").checked,
      describe: () => describeMatch(game, match) });
    playing = false;
    match.close();
    view.hidden = false;
    // Back may have been pressed in the lobby just before the match began.
    if (!history.state?.friends) history.pushState({ friends: true }, "");
    if (how === "leave") return close();
    if (session?.station !== station) return render(); // lost during the match
    wantReady = how === "again";
    follow(station.state);
    $("friends-status").focus({ preventScroll: true });
  }

  const send = (message) => session?.station.send(message);
  $("friends-host").addEventListener("click", () => open("choose"));
  $("friends-join").addEventListener("click", () => begin({ type: "join" }));
  $("friends-theirs").addEventListener("click", () => {
    action = { type: "join" };
    send(action);
  });
  $("friends-anyway").addEventListener("click", () => send({ ...action, profileId: Number($("friends-profile").value), force: true }));
  $("friends-retry").addEventListener("click", () => begin(action));
  $("friends-resume").addEventListener("click", () => session?.station.context.resume().catch(() => {}));
  $("friends-ready").addEventListener("click", () => send({ type: "ready", ready: !session.station.state.players.find((p) => p.self)?.ready }));
  $("friends-game").addEventListener("change", () => send({ type: "game", gameId: Number($("friends-game").value) }));
  $("friends-connection").addEventListener("click", () => connection.open(() => $("friends-connection").focus({ preventScroll: true })));
  $("friends-leave").addEventListener("click", close);
  $("friends-ask-leave").addEventListener("click", close);
  $("friends-stay").addEventListener("click", () => {
    asking = false;
    history.pushState({ friends: true }, "");
    render();
  });
  // Back asks before it leaves a session. During a match, the play screen handles it.
  window.addEventListener("popstate", () => {
    if (screen === "closed" || playing || history.state?.friends) return;
    if (connection.isOpen()) {
      connection.close();
      return history.pushState({ friends: true }, "");
    }
    if (!session) return close();
    asking = true;
    render();
    $("friends-stay").focus();
  });
  showFarewell();
}
