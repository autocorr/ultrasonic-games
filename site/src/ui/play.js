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
 * @param {{game: object, match: {state: object, tick: (input: object) => void, result?: () => {place: number}}, stage: HTMLElement,
 *   sound: () => boolean, again: () => object, describe: (match: object) => {title: string, lines: string[]},
 *   aimKey?: (n: number) => number|undefined}} options `again` makes the next match
 * @returns {Promise<void>} resolves when the person goes back to the menu
 */
export function play({ game, match, stage, sound, again, describe, aimKey }) {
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
  const ctx = canvas.getContext("2d", { alpha: false });
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const scheme = matchMedia("(prefers-color-scheme: dark)");
  const controls = game.makeControls();
  const listeners = []; // removed one by one: Safari before 15 has no `signal` option
  const listen = (target, type, handler, options) => {
    target.addEventListener(type, handler, options);
    listeners.push(() => target.removeEventListener(type, handler, options));
  };

  let mode = "counting"; // counting, playing, paused, over
  let countFrom = null;
  let shownCount = 0;
  let last = null;
  let debt = 0;
  let frame = 0;
  let view = null;
  let overAt = 0;
  let depth = window.history.state?.depth ?? 0;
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
    controls.resize(layout, width);
    view = { ctx, layout, width, height, colors: readColors(), still: motion.matches };
    draw();
  }
  const draw = () => game.render(match.state, view);

  function show(heading, lines, mainLabel, focus) {
    title.textContent = heading;
    body.replaceChildren(...lines.map((line) => Object.assign(document.createElement("p"), { textContent: line })));
    main.textContent = mainLabel;
    overlay.hidden = false;
    pauseButton.hidden = true;
    focus.focus({ preventScroll: true });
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
    if (mode !== "playing" && mode !== "counting") return;
    mode = "paused";
    count.hidden = true;
    controls.release();
    show("Paused", [], "Resume", main);
  }
  function finish(outcome) {
    mode = "over";
    overAt = performance.now();
    controls.release();
    hear(outcome);
    const { title: heading, lines } = describe(match);
    show(heading, lines, "Play again", panel); // not the button: Space may still be on its way to drop a piece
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

  function advance(now) {
    debt = Math.min(debt + now - last, MAX_CATCH_UP_TICKS * TICK_MS);
    last = now;
    for (; debt >= TICK_MS; debt -= TICK_MS) {
      match.tick(controls.take(now));
      const { state } = match;
      const names = new Set(state.events.map(soundFor).filter(Boolean));
      if (names.has("clear") || names.has("big") || names.has("drop")) names.delete("lock");
      if (!names.has("lost")) for (const name of names) hear(name);
      controls.follow(state, now);
      const { phase, opponentsLeft } = game.status(state);
      if (phase !== 0) return finish(match.result?.().place === 1 ? "won" : "lost");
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
      for (const remove of listeners) remove();
      watcher.disconnect();
      audio?.context.suspend().catch(() => {});
      if (depth) history.go(-depth);
      awake.then((lock) => lock.release());
      stage.hidden = true;
      count.hidden = true;
      document.documentElement.classList.remove("in-game");
      resolve();
    };

    // Going back pauses a game, and leaves from anywhere else. Entries are added only after a tap: browsers may skip others.
    const holdBack = () => {
      while (depth < BACK_STEPS) history.pushState({ depth: ++depth }, "");
    };
    listen(window, "popstate", (e) => {
      depth = e.state?.depth ?? 0;
      if (mode === "playing" || mode === "counting") pause();
      else leave();
    });
    const settled = () => {
      if (mode !== "over" || performance.now() - overAt >= RESULT_GUARD_MS) return true;
      panel.focus({ preventScroll: true }); // the early tap has focused a button, which Space would press
      return false;
    };
    const goOn = () => {
      if (!settled()) return;
      if (sound()) openSounds();
      if (mode === "over") {
        match = again();
        resize();
      }
      holdBack();
      startCount();
    };
    listen(quit, "click", () => settled() && leave());
    listen(main, "click", goOn);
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
      else controls.tapped(tap.x);
    }));
    listen(canvas, "pointercancel", (e) => controls.cancel(e.pointerId));
    // Safari still zooms and selects during a fast game unless these are refused.
    for (const type of ["touchstart", "touchmove", "contextmenu", "dblclick"]) listen(canvas, type, (e) => e.preventDefault(), { passive: false });

    listen(window, "keydown", (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.code === "Escape" || e.code === "KeyP") {
        if (mode === "paused") goOn();
        else pause();
        return e.preventDefault();
      }
      if (e.key === "Enter" && mode === "over" && document.activeElement === panel) return goOn();
      if (mode !== "playing" && mode !== "counting") return;
      const aim = /^Digit[1-9]$/.test(e.code) ? aimKey?.(Number(e.code.slice(5))) : undefined;
      if (aim !== undefined && match.state.opponents.length > 1) controls.add({ aim });
      if (!controls.uses(e.code)) return;
      e.preventDefault();
      if (!e.repeat) controls.keyDown(e.code);
    });
    listen(window, "keyup", (e) => controls.keyUp(e.code));

    canvas.setAttribute("aria-label", `${game.name} game`);
    hint.textContent = game.hint?.[matchMedia("(any-pointer: coarse)").matches ? "touch" : "keys"] ?? "";
    hint.hidden = !game.hint;
    stage.hidden = false;
    document.documentElement.classList.add("in-game");
    const watcher = new ResizeObserver(resize);
    watcher.observe(stage);
    listen(scheme, "change", resize);
    listen(motion, "change", resize);
    resize();
    holdBack();
    startCount();
    frame = requestAnimationFrame(loop);
  });
}
