// SPDX-License-Identifier: GPL-3.0-or-later
// The game host: fixed-step loop, input, sound, pausing and the result (architecture section 8).

import { Controls, isGameKey } from "./controls.js";
import { makeSounds, soundFor } from "./sounds.js";
import { keepAwake } from "./wakelock.js";

const TICK_MS = 1000 / 60;
const MAX_CATCH_UP_TICKS = 15; // after a longer stall, solo and practice games slow down instead
const COUNTDOWN = 3;
const COUNT_MS = 700;

const readColors = () => {
  const style = getComputedStyle(document.documentElement);
  const get = (name) => style.getPropertyValue(name).trim();
  return { bg: get("--bg"), ink: get("--ink"), muted: get("--muted"), line: get("--line"), accents: [1, 2, 3, 4].map((n) => get(`--accent-${n}`)) };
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
 * @param {{game: object, match: {state: object, tick: (input: object) => void, place?: () => number}, stage: HTMLElement,
 *   sound: () => boolean, again: () => object, describe: (match: object, outcome: "won"|"lost") => {title: string, lines: string[]},
 *   aimKey?: (n: number) => number|undefined}} options `again` makes the next match
 * @returns {Promise<void>} resolves when the person goes back to the menu
 */
export function play({ game, match, stage, sound, again, describe, aimKey }) {
  const canvas = stage.querySelector("canvas");
  const pauseButton = stage.querySelector("[data-pause]");
  const overlay = stage.querySelector("[data-overlay]");
  const title = overlay.querySelector("h2");
  const body = overlay.querySelector("[data-lines]");
  const main = overlay.querySelector("[data-main]");
  const quit = overlay.querySelector("[data-quit]");
  const digit = stage.querySelector("[data-count]");
  const count = digit.parentElement;
  const ctx = canvas.getContext("2d", { alpha: false });
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const scheme = matchMedia("(prefers-color-scheme: dark)");
  const controls = new Controls();
  const ending = new AbortController();
  const listen = (target, type, handler, options = {}) => target.addEventListener(type, handler, { ...options, signal: ending.signal });

  let mode = "counting"; // counting, playing, paused, over
  let countFrom = null;
  let shownCount = 0;
  let last = null;
  let debt = 0;
  let pieces = 0;
  let frame = 0;
  let view = null;
  let sounds = sound() ? openSounds() : null;
  const awake = keepAwake();

  const hear = (name) => {
    if (sound()) (sounds ??= openSounds())?.play(name);
  };

  function resize() {
    const width = stage.clientWidth;
    const height = stage.clientHeight;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const layout = game.layout(match.state, { width, height, dpr });
    controls.resize({ cell: layout.cell, width });
    view = { ctx, layout, width, height, colors: readColors(), still: motion.matches };
    draw();
  }
  const draw = () => game.render(match.state, view);

  function show(heading, lines, mainLabel) {
    title.textContent = heading;
    body.replaceChildren(...lines.map((line) => Object.assign(document.createElement("p"), { textContent: line })));
    main.textContent = mainLabel;
    overlay.hidden = false;
    pauseButton.hidden = true;
    main.focus({ preventScroll: true });
  }
  function hideOverlay() {
    overlay.hidden = true;
    pauseButton.hidden = false;
    main.blur();
  }

  function startCount() {
    mode = "counting";
    countFrom = null;
    shownCount = 0;
    controls.release();
    hideOverlay();
  }
  function pause() {
    if (mode !== "playing" && mode !== "counting") return;
    mode = "paused";
    count.hidden = true;
    controls.release();
    show("Paused", [], "Resume");
  }
  function finish(outcome) {
    mode = "over";
    controls.release();
    hear(outcome);
    const { title: heading, lines } = describe(match, outcome);
    show(heading, lines, "Play again");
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
  }

  function advance(now) {
    debt = Math.min(debt + now - last, MAX_CATCH_UP_TICKS * TICK_MS);
    last = now;
    for (; debt >= TICK_MS; debt -= TICK_MS) {
      match.tick(controls.take(now));
      const { state } = match;
      const names = new Set(state.events.map(soundFor).filter(Boolean));
      if (names.has("clear") || names.has("big") || names.has("drop")) names.delete("lock");
      if (!names.has("lost")) for (const name of names) hear(name);
      if (state.pieces !== pieces) {
        pieces = state.pieces;
        controls.newPiece(now);
      }
      const { phase, opponentsLeft } = game.status(state);
      if (phase !== 0) return finish(match.place?.() === 1 ? "won" : "lost");
      if (state.opponents.length && !opponentsLeft) return finish("won");
    }
  }

  function loop(now) {
    frame = requestAnimationFrame(loop);
    if (mode === "counting") countDown(now);
    if (mode === "playing") {
      advance(now);
      draw();
    }
  }

  return new Promise((resolve) => {
    const leave = () => {
      cancelAnimationFrame(frame);
      ending.abort();
      awake.then((lock) => lock.release());
      stage.hidden = true;
      count.hidden = true;
      document.documentElement.classList.remove("in-game");
      resolve();
    };

    // Going back pauses a game, and leaves from anywhere else.
    history.pushState({ game: true }, "");
    listen(window, "popstate", () => {
      if (mode === "playing" || mode === "counting") {
        history.pushState({ game: true }, "");
        pause();
      } else leave();
    });
    listen(quit, "click", () => history.back());
    listen(main, "click", () => {
      if (sound()) openSounds();
      if (mode === "over") {
        match = again();
        pieces = 0;
        resize();
      }
      startCount();
    });
    listen(pauseButton, "click", pause);
    listen(document, "visibilitychange", () => document.visibilityState === "hidden" && pause());
    listen(window, "blur", () => controls.release());

    const touch = (handler) => (event) => {
      event.preventDefault();
      if (mode === "playing" || mode === "counting") handler(event);
    };
    listen(canvas, "pointerdown", touch((e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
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
      else controls.turnAt(tap.x);
    }));
    listen(canvas, "pointercancel", (e) => controls.cancel(e.pointerId));
    // Safari still zooms and selects during a fast game unless these are refused.
    for (const type of ["touchstart", "touchmove", "contextmenu", "dblclick"]) listen(canvas, type, (e) => e.preventDefault(), { passive: false });

    listen(window, "keydown", (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.code === "Escape" || e.code === "KeyP") {
        if (mode === "paused") startCount();
        else pause();
        return e.preventDefault();
      }
      if (mode !== "playing" && mode !== "counting") return;
      const aim = /^Digit[1-9]$/.test(e.code) ? aimKey?.(Number(e.code.at(-1))) : undefined;
      if (aim !== undefined && match.state.opponents.length > 1) controls.add({ aim });
      if (!isGameKey(e.code)) return;
      e.preventDefault();
      if (!e.repeat) controls.keyDown(e.code);
    });
    listen(window, "keyup", (e) => controls.keyUp(e.code));

    stage.hidden = false;
    document.documentElement.classList.add("in-game");
    const watcher = new ResizeObserver(resize);
    watcher.observe(stage);
    ending.signal.addEventListener("abort", () => watcher.disconnect());
    listen(scheme, "change", resize);
    listen(motion, "change", resize);
    resize();
    startCount();
    frame = requestAnimationFrame(loop);
  });
}
