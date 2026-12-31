// SPDX-License-Identifier: GPL-3.0-or-later
// "Connection": how well the phones hear each other, and codes to copy, without leaving the game (architecture section 9).

import { EVENT_CODES } from "../diag/events.js";
import { adviseLink, linkBars } from "../diag/link-meter.js";
import { matchLines } from "../diag/match-log.js";
import { createSlotView, drawMark } from "../diag/slot-view.js";
import { SETTINGS, load, save } from "./menu.js";
import { siteVersion } from "./offline.js";

const KEY = [["heard", "heard"], ["missed", "you missed it"], ["preamble", "heard, not read"], ["sent", "sent"], ["unheard", "someone missed it"], ["late", "sent too late"]];
const NO_FIGURES = { lossPct: [], missedPct: [], snrDb: [], silenceS: [], silenceOfUsS: [] };

// Losses are rounded up, so that a loss is never hidden; signals down.
const percent = (value) => (value === undefined || value === null ? "–" : `${Math.ceil(value)}%`);
const signal = (value) => (value === undefined || value === null ? "–" : `${Math.floor(value)} dB`.replace("-", "\u2212"));
const longest = (values) => values.reduce((most, v) => (v !== null && v > (most ?? -1) ? v : most), null);

const element = (tag, properties, ...children) => {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
};

/** The text to copy. */
export function connectionText({ matches, events, version }) {
  return [...matchLines(matches), ...(events ? [`Events  ${events}`] : []), ...(version ? [`Site    ${version}`] : [])].join("\n");
}

/**
 * @param {{log: import("../diag/match-log.js").MatchLog, barsOf: (state: object) => number}} options `barsOf` judges the link before
 *   there are figures of a match
 */
export function makeConnection({ log, barsOf }) {
  const $ = (id) => document.getElementById(id);
  const panel = $("connection");
  const plot = createSlotView($("connection-plot"));
  const strip = createSlotView($("strip"), { thin: true });
  const buttons = [...document.querySelectorAll("[data-connection]")];
  let station = null;
  let version = null;
  let closed = null; // what to do when the panel closes
  siteVersion().then((found) => { version = found?.slice(0, 8) ?? null; });

  for (const button of buttons) {
    const bars = element("span", { className: "bars" }, ...[1, 2, 3].map(() => element("i", {})));
    bars.setAttribute("aria-hidden", "true");
    button.prepend(bars);
  }
  $("connection-key").append(...KEY.map(([mark, words]) => {
    const canvas = element("canvas", {});
    canvas.dataset.mark = mark;
    canvas.setAttribute("aria-hidden", "true");
    return element("span", {}, canvas, words);
  }));
  $("connection-strip").checked = load(SETTINGS).strip === true;
  $("connection-strip").addEventListener("change", () => save(SETTINGS, { strip: $("connection-strip").checked }));

  const isOpen = () => !panel.hidden;

  function showBars() {
    const figures = log.figures();
    const level = (figures && linkBars(figures)) ?? (station?.state ? barsOf(station.state) : 0);
    for (const button of buttons) button.querySelectorAll("i").forEach((bar, n) => bar.classList.toggle("on", n < level));
  }

  function render() {
    const state = station?.state;
    const found = log.figures();
    const figures = found ?? NO_FIGURES;
    const players = found ? found.roster.filter((id) => id !== found.slot) : (state?.players ?? []).filter((p) => !p.self).map((p) => p.id);
    $("connection-players").replaceChildren(...players.map((id) => element("tr", {},
      element("td", { textContent: id + 1 }),
      ...[figures.lossPct[id], figures.missedPct[id]].map((value) => element("td", { textContent: percent(value), className: value >= 10 ? "high" : "" })),
      element("td", { textContent: signal(figures.snrDb[id] ?? state?.players.find((p) => p.id === id)?.snrDb) }))));
    $("connection-table").hidden = !players.length;
    $("connection-advice").textContent = found ? adviseLink(found) : "Losses are counted during a match.";
    const [from, to] = [longest(figures.silenceS), longest(figures.silenceOfUsS)];
    const levelDb = state?.levelDb ?? found?.levelDb ?? null;
    $("connection-more").textContent = [
      from === null ? "" : `Longest silence: ${from.toFixed(1)} s.`,
      to ? `Longest time that someone missed you: ${to.toFixed(1)} s.` : "",
      levelDb === null ? "" : `Sending at ${signal(levelDb)}.`,
    ].filter(Boolean).join(" ");
    const events = log.events.summary();
    const text = connectionText({ matches: log.matches, events, version });
    if ($("connection-codes").textContent !== text) $("connection-codes").textContent = text; // keeps a selection
    $("connection-events").replaceChildren(...Array.from(log.events.counts, ([code, count]) =>
      element("p", {}, element("strong", { textContent: `${code}${count > 1 ? `x${count}` : ""} ${EVENT_CODES[code].title}. ` }), EVENT_CODES[code].hint)));
    plot.draw();
  }

  function close() {
    if (!isOpen()) return;
    panel.hidden = true;
    closed?.();
    closed = null;
  }

  $("connection-close").addEventListener("click", close);
  panel.addEventListener("keydown", (event) => {
    event.stopPropagation(); // the game must not hear it
    if (event.key === "Escape") close();
  });
  $("connection-copy").addEventListener("click", async () => {
    const button = $("connection-copy");
    try {
      await navigator.clipboard.writeText($("connection-codes").textContent);
      button.textContent = "Copied";
    } catch {
      getSelection().selectAllChildren($("connection-codes"));
      button.textContent = "Selected: use Copy in the menu";
    }
    setTimeout(() => { button.textContent = "Copy all"; }, 3000);
  });

  return {
    isOpen,
    close,
    /** @param {() => void} [onClose] */
    open(onClose = null) {
      closed = onClose;
      panel.hidden = false;
      panel.scrollTop = 0;
      for (const canvas of $("connection-key").querySelectorAll("canvas")) drawMark(canvas, canvas.dataset.mark);
      render();
      $("connection-close").focus({ preventScroll: true });
    },
    /** Whether the thin plot is wanted while playing. */
    get strip() {
      return $("connection-strip").checked;
    },
    showBars,
    drawStrip: strip.draw,
    /** @returns {() => void} stops following */
    follow(next) {
      station = next;
      plot.clear();
      strip.clear();
      const leave = log.follow(next);
      const reported = new Set(); // a player's first report in a match is still about the lobby
      const stops = [
        next.on("match", () => reported.clear()),
        next.on("heard", ({ sender, heardUs }) => {
          const first = !reported.has(sender);
          reported.add(sender);
          if (heardUs || first) return;
          plot.unheard();
          strip.unheard();
        }),
        next.on("slot", (message) => {
          plot.push(message, next.state?.self ?? null);
          strip.push(message, next.state?.self ?? null);
          showBars();
          if (isOpen()) render();
        }),
      ];
      return () => {
        for (const stop of stops) stop();
        leave();
        station = null;
        if (isOpen()) render();
      };
    },
  };
}
