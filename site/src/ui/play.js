// SPDX-License-Identifier: GPL-3.0-or-later
// The game host: fixed-step loop, input, sound, pausing and the result (architecture section 8).

import { makeSounds, soundFor } from "./sounds.js";
import { keepAwake } from "./wakelock.js";

const TICK_MS = 1000 / 60;
const MAX_CATCH_UP_TICKS = 15; // after a longer stall, solo and practice games slow down instead
const COUNTDOWN = 3;
const COUNT_MS = 700;
const RESULT_GUARD_MS = 700; // taps meant for the game must not press the result's buttons
const BACK_STEPS = 2; // history entries during a game: the first Back pauses, the second leaves
const MAX_TICKS_PER_FRAME = 300; // a match over sound that fell behind catches up this fast

const readColors = () => {
  const style = getComputedStyle(document.documentElement);
  const get = (name) => style.getPropertyValue(name).trim();
  return {
    bg: get("--bg"), ink: get("--ink"), muted: get("--muted"), line: get("--line"),
    accents: [1, 2, 3, 4].map((n) => get(`--accent-${n}`)),
    pieces: [1, 2, 3, 4, 5, 6, 7].map((n) => get(`--piece-${n}`)),
  };
};

let audio = null;
/** Must first be called from a tap, or the browser keeps it silent. */
function openSounds() {
  try {
    audio ??= makeAudio();
    audio.context.resume().catch(() => {});
    return audio.sounds;
  } catch {
    return null; // the game is fully playable without sound
  }
}
function makeAudio() {
  const context = new AudioContext();
  return { context, sounds: makeSounds(context) };
}

/**
 * Plays one match on the full-screen `stage` until the person leaves it.
 *
 * A match with `due` (see session/live.js) follows the match clock: it cannot be paused, the session decides its
 * result, and there is no next match here. Its `describe` may also name the buttons and hold the main one back.
 * `details` (ui/connection.js) shows the links of a match over sound.
 * @param {{game: object, match: {state: object, tick: (input: object) => void, result?: () => {place: number}, due?: () => number},
 *   stage: HTMLElement, sound: () => boolean, again?: () => object,
 *   describe: (match: object) => {title: string, lines: string[], main?: string, quit?: string, wait?: boolean},
 *   aimKey?: (n: number) => number|undefined}} options `again` makes the next match
 * @returns {Promise<"again"|"lobby"|"leave">} resolves when the person goes on or back: from a match over sound, "again"
 *   asks for the next one and "lobby" only goes back
 */
export function play({ game, match, stage, sound, again, describe, aimKey, details = null }) {
  const canvas = stage.querySelector("canvas");
  const pauseButton = stage.querySelector("[data-pause]");
  const overlay = stage.querySelector("[data-overlay]");
  const panel = overlay.querySelector("[role=dialog]");
  const title = overlay.querySelector("h2");
  const body = overlay.querySelector("[data-lines]");
  const main = overlay.querySelector("[data-main]");
  const quit = overlay.querySelector("[data-quit]");
  const digit = stage.querySelector("[data-count]");
  const count = digit.parentElement;
  const hint = stage.querySelector("[data-hint]");
  const more = stage.querySelector("[data-connection]");
  const ctx = canvas.getContext("2d", { alpha: false });
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const scheme = matchMedia("(prefers-color-scheme: dark)");
  const controls = game.makeControls();
  const hintKind = matchMedia("(any-pointer: coarse)").matches ? "touch" : "keys";
  const listeners = []; // removed one by one: Safari before 15 has no `signal` option
  const listen = (target, type, handler, options) => {
    target.addEventListener(type, handler, options);
    listeners.push(() => target.removeEventListener(type, handler, options));
  };

  const live = match.due ? match : null;
  let mode = "counting"; // counting, playing, paused, over
  let asking = false; // whether to leave a match over sound, which goes on meanwhile
  let shown = ""; // what the result says, to follow its changes
  let countFrom = null;
  let shownCount = 0;
  let last = null;
  let debt = 0;
  let frame = 0;
  let view = null;
  let overAt = 0;
  let depth = window.history.state?.depth ?? 0;
  const soundsFor = () => {
    if (!live) return openSounds();
    try {
      return makeSounds(live.context);
    } catch {
      return null;
    }
  };
  let sounds = sound() ? soundsFor() : null;
  const awake = keepAwake();

  const hear = (name) => {
    if (sound()) (sounds ??= soundsFor())?.play(name);
  };

  function resize() {
    const width = stage.clientWidth;
    const height = canvas.clientHeight; // the thin plot may take some of the stage
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const layout = game.layout(match.state, { width, height, dpr });
    controls.resize(layout, width);
    view = { ctx, layout, width, height, colors: readColors(), still: motion.matches };
    draw();
    if (live) details?.drawStrip();
  }
  const draw = () => game.render(match.state, view);

  function show(heading, lines, mainLabel, focus, quitLabel = "Back to menu") {
    title.textContent = heading;
    body.replaceChildren(...lines.map((line) => Object.assign(document.createElement("p"), { textContent: line })));
    main.textContent = mainLabel;
    main.disabled = false;
    quit.textContent = quitLabel;
    overlay.hidden = false;
    pauseButton.hidden = true;
    if (!details?.isOpen()) focus.focus({ preventScroll: true });
  }
  function hideOverlay() {
    overlay.hidden = true;
    pauseButton.hidden = false;
    document.activeElement?.blur();
  }

  function startCount() {
    mode = "counting";
    countFrom = null;
    shownCount = 0;
    controls.release();
    hideOverlay();
  }
  function pause() {
    if ((mode !== "playing" && mode !== "counting") || asking) return;
    count.hidden = true;
    controls.release();
    if (live) {
      asking = true;
      show("Leave the match?", ["The game goes on while you decide."], "Keep playing", main, "Leave the match");
    } else {
      mode = "paused";
      show("Paused", [], "Resume", main);
    }
  }
  function finish(outcome) {
    mode = "over";
    asking = false;
    overAt = performance.now();
    controls.release();
    count.hidden = true;
    hear(outcome);
    showResult();
  }
  function showResult() {
    const { title: heading, lines, main: mainLabel = "Play again", quit: quitLabel, wait = false } = describe(match);
    show(heading, lines, mainLabel, panel, quitLabel); // not the button: Space may still be on its way to drop a piece
    main.disabled = wait;
  }

  function countDown(now) {
    countFrom ??= now;
    const left = COUNTDOWN - Math.floor((now - countFrom) / COUNT_MS);
    if (left > 0) {
      if (left !== shownCount) {
        shownCount = left;
        digit.textContent = left;
        count.hidden = false;
        hear("count");
      }
      return;
    }
    count.hidden = true;
    mode = "playing";
    last = now;
    debt = 0;
    controls.begin(now);
  }

  function tick(input, now, quiet = false) {
    match.tick(input);
    const { state } = match;
    const names = new Set(state.events.map(soundFor).filter(Boolean));
    if (names.has("clear") || names.has("big") || names.has("drop")) names.delete("lock");
    if (!names.has("lost") && !quiet) for (const name of names) hear(name);
    controls.follow(state, now);
  }

  function advance(now) {
    debt = Math.min(debt + now - last, MAX_CATCH_UP_TICKS * TICK_MS);
    last = now;
    for (; debt >= TICK_MS; debt -= TICK_MS) {
      tick(controls.take(now), now);
      const { state } = match;
      const { phase, opponentsLeft } = game.status(state);
      if (phase !== 0) return finish(match.result?.().place === 1 ? "won" : "lost");
      if (state.opponents.length && !opponentsLeft) return finish("won");
    }
  }

  /** The box over the board: a number with the hint under it, or a note alone. */
  function say(number, note, top = false) {
    count.hidden = asking || (!number && !note);
    count.classList.toggle("note", top);
    digit.hidden = !number;
    hint.hidden = !note;
    if (digit.textContent !== String(number)) digit.textContent = number;
    if (hint.textContent !== note) hint.textContent = note; // announced once
  }

  /** One frame of a match over sound: the clock says how far the game should be, the session when it is over. */
  function followMatch(now) {
    const result = live.result();
    const gone = live.gone();
    if (result || gone) {
      const said = JSON.stringify([result, gone]);
      if (mode !== "over") finish(result ? (result.place === 1 ? "won" : "lost") : "");
      else if (said !== shown) showResult();
      shown = said;
      return;
    }
    if (mode === "over") { // the result was taken back: a lost player was heard again
      mode = "playing";
      hideOverlay();
    }

    const wait = live.startsIn();
    if (wait > 0) {
      mode = "counting";
      const left = Math.ceil(wait);
      if (left !== shownCount && left <= COUNTDOWN) hear("count");
      shownCount = left;
      return say(left, game.hint?.[hintKind] ?? "");
    }
    if (mode === "counting") {
      mode = "playing";
      controls.begin(now);
    }

    const due = live.due();
    const behind = due > MAX_CATCH_UP_TICKS; // what was pressed meanwhile is not replayed
    for (let n = Math.min(due, MAX_TICKS_PER_FRAME); n > 0; n--) tick(behind ? {} : controls.take(now), now, behind);

    const { phase, opponentsLeft } = game.status(match.state);
    if (phase !== 0) say("", `You are out. ${opponentsLeft} still playing.`);
    else say("", live.notice(), true);
  }

  function loop(now) {
    frame = requestAnimationFrame(loop);
    if (live) {
      followMatch(now);
      return draw(); // the others' boards change even while this one stands still
    }
    if (mode === "counting") countDown(now);
    if (mode === "playing") {
      advance(now);
      draw();
    }
  }

  return new Promise((resolve) => {
    const leave = (how = "leave") => {
      cancelAnimationFrame(frame);
      for (const remove of listeners) remove();
      watcher.disconnect();
      details?.close();
      stage.classList.remove("with-strip");
      audio?.context.suspend().catch(() => {});
      awake.then((lock) => lock.release());
      stage.hidden = true;
      count.hidden = true;
      count.classList.remove("note");
      digit.hidden = false;
      document.documentElement.classList.remove("in-game");
      // Going back takes a moment. Whoever is next must find the history as it was.
      if (depth) {
        window.addEventListener("popstate", () => resolve(how), { once: true });
        history.go(-depth);
      } else resolve(how);
    };

    // Going back pauses a game, and leaves from anywhere else. Entries are added only after a tap: browsers may skip others.
    const holdBack = () => {
      while (depth < BACK_STEPS) history.pushState({ depth: ++depth }, "");
    };
    listen(window, "popstate", (e) => {
      depth = e.state?.depth ?? 0;
      if (details?.isOpen()) return details.close();
      if ((mode === "playing" || mode === "counting") && !asking) pause();
      else leave(live && mode === "over" ? "lobby" : "leave");
    });
    const settled = () => {
      if (mode !== "over" || performance.now() - overAt >= RESULT_GUARD_MS) return true;
      panel.focus({ preventScroll: true }); // the early tap has focused a button, which Space would press
      return false;
    };
    const wake = () => {
      if (live && live.context.state !== "running") live.context.resume().catch(() => {});
    };
    const goOn = () => {
      if (!settled() || main.disabled) return;
      wake();
      if (live) {
        if (mode === "over") return leave(live.gone() ? "lobby" : "again");
        asking = false;
        holdBack();
        return hideOverlay();
      }
      if (sound()) openSounds();
      if (mode === "over") {
        match = again();
        resize();
      }
      holdBack();
      startCount();
    };
    listen(quit, "click", () => settled() && leave("leave"));
    listen(main, "click", goOn);
    listen(pauseButton, "click", pause);
    listen(more, "click", () => {
      if (!settled()) return;
      wake();
      holdBack();
      details.open(() => {
        stage.classList.toggle("with-strip", details.strip);
        if (!overlay.hidden) panel.focus({ preventScroll: true });
      });
    });
    listen(document, "visibilitychange", () => {
      if (document.visibilityState !== "hidden") return;
      if (live) controls.release();
      else pause();
    });
    listen(window, "blur", () => controls.release());

    const touch = (handler) => (event) => {
      event.preventDefault();
      if ((mode === "playing" || mode === "counting") && !asking) handler(event);
    };
    listen(canvas, "pointerdown", touch((e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      wake();
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch { /* the pointer is already gone */ }
      controls.down(e.pointerId, e.offsetX, e.offsetY, e.timeStamp);
    }));
    listen(canvas, "pointermove", touch((e) => controls.move(e.pointerId, e.offsetX, e.offsetY, e.timeStamp)));
    listen(canvas, "pointerup", touch((e) => {
      const tap = controls.up(e.pointerId, e.offsetX, e.offsetY, e.timeStamp);
      if (!tap) return;
      const input = game.tapAt(match.state, view.layout, tap.x, tap.y);
      if (input) controls.add(input);
      else controls.tapped(tap.x);
    }));
    listen(canvas, "pointercancel", (e) => controls.cancel(e.pointerId));
    // Safari still zooms and selects during a fast game unless these are refused.
    for (const type of ["touchstart", "touchmove", "contextmenu", "dblclick"]) listen(canvas, type, (e) => e.preventDefault(), { passive: false });

    listen(window, "keydown", (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || details?.isOpen()) return;
      if (e.code === "Escape" || e.code === "KeyP") {
        if (mode === "paused" || asking) goOn();
        else pause();
        return e.preventDefault();
      }
      if (e.key === "Enter" && mode === "over" && document.activeElement === panel) return goOn();
      if ((mode !== "playing" && mode !== "counting") || asking) return;
      const aim = /^Digit[1-9]$/.test(e.code) ? aimKey?.(Number(e.code.slice(5))) : undefined;
      if (aim !== undefined && match.state.opponents.length > 1) controls.add({ aim });
      if (!controls.uses(e.code)) return;
      e.preventDefault();
      if (!e.repeat) controls.keyDown(e.code);
    });
    listen(window, "keyup", (e) => controls.keyUp(e.code));

    canvas.setAttribute("aria-label", `${game.name} game`);
    pauseButton.setAttribute("aria-label", live ? "Leave the match" : "Pause");
    hint.textContent = game.hint?.[hintKind] ?? "";
    hint.hidden = !game.hint;
    more.hidden = !details;
    stage.classList.toggle("with-strip", Boolean(details?.strip));
    stage.hidden = false;
    document.documentElement.classList.add("in-game");
    const watcher = new ResizeObserver(resize);
    watcher.observe(stage);
    watcher.observe(canvas);
    listen(scheme, "change", resize);
    listen(motion, "change", resize);
    resize();
    holdBack();
    startCount();
    frame = requestAnimationFrame(loop);
  });
}
