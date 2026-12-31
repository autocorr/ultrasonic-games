// SPDX-License-Identifier: GPL-3.0-or-later
// The diagnostics page: buttons, results, codes and event log. The tests themselves are in run-tests.js.

import { openAudio } from '../audio/engine.js';
import { AUDIO_PATHS, supportedPaths } from '../audio/paths.js';
import { openStation } from '../session/client.js';
import { offlineStatus, siteVersion, watchOffline } from '../ui/offline.js';
import { keepAwake } from '../ui/wakelock.js';
import { collectEnv } from './env.js';
import { EVENT_CODES, EventLog } from './events.js';
import { ALL_LEVELS, formatLevel } from './levels.js';
import { TestRunner } from './run-tests.js';
import { matchLines, storedMatches } from './match-log.js';
import { createSlotView } from './slot-view.js';
import { createSpectrumView } from './spectrum-view.js';
import { encodeWav } from './wav.js';

const $ = (id) => document.getElementById(id);
/** Creates an element; children are nodes or text, never HTML. */
function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

const paths = supportedPaths();
const pathName = (id) => AUDIO_PATHS.find((p) => p.id === id).name;
const codes = []; // lines for the list of all codes
const matches = storedMatches(); // played on the game page
let version = null;

// ---- Event log ----------------------------------------------------------------

const log = new EventLog({ onChange: showEvents });

function showEvents() {
  const latest = new Map(log.entries.map((entry) => [entry.code, entry]));
  $('no-events').hidden = true;
  $('events').replaceChildren(...Array.from(log.counts, ([code, count]) => {
    const { title, hint } = EVENT_CODES[code];
    const entry = latest.get(code);
    const time = entry ? new Date(entry.time).toLocaleTimeString() : '';
    return el('p', '', el('strong', '', el('code', '', count > 1 ? `${code}x${count}` : code), ` ${title}. `), hint, ' ',
      el('span', 'muted', `(${[entry?.detail, time].filter(Boolean).join(', ')})`));
  }));
  showCodes();
}

// ---- Results ------------------------------------------------------------------

function showCodes() {
  const events = log.summary();
  const lines = [...codes.map(([name, code]) => `${name.padEnd(6)} ${code}`), ...matchLines(matches)];
  if (events) lines.push(`Events ${events}`);
  $('codes-panel').hidden = lines.length === 0;
  if (version) lines.push(`Site   ${version}`);
  $('codes').textContent = lines.join('\n');
}

function showResult({ test, title: name = test, path, code, event, verdict, headline, reading, advice, tones, devices }) {
  const title = path === null ? name : `${name} path ${path}: ${pathName(path)}`;
  const card = el('article', 'panel result',
    el('div', 'row', el('h3', '', title), el('span', `badge badge-${verdict}`, headline)));
  const shown = [code, event].filter(Boolean);
  for (const text of shown) {
    // Lines may break only between groups of four, never inside one.
    const groups = text.match(/[^-]+-?/g).flatMap((group) => [el('span', '', group), el('wbr')]);
    card.append(el('span', 'code', ...groups));
  }
  card.append(el('p', '', reading));
  if (event) card.append(el('p', '', `${event}: ${EVENT_CODES[event].title}. ${EVENT_CODES[event].hint}`));
  if (advice) card.append(el('p', '', el('strong', '', advice)));
  if (tones && code) {
    const row = (t) => el('tr', '', el('td', '', `${t.khz} kHz`), el('td', '', t.snr),
      el('td', '', t.inBand ? (t.ok ? 'reached' : 'missed') : 'not required'));
    card.append(el('details', '', el('summary', '', 'Signal over noise, tone by tone'),
      el('table', '', el('tbody', '', ...tones.map(row)))));
  }
  if (devices) {
    const row = (cell, ...texts) => el('tr', '', ...texts.map((text) => el(cell, '', text)));
    card.append(el('table', '', el('thead', '', row('th', 'From', 'Frames lost', 'SNR')),
      el('tbody', '', ...devices.map((d) => row('td', d.name, d.loss, d.snr)))));
  }
  $('results').append(card);
  $('results').hidden = false;
  card.scrollIntoView({ block: 'nearest' });
  if (shown.length) codes.push([path === null ? name : `${name} ${path}`, shown.join(' ')]);
  showCodes();
}

// ---- Offline copy and version ---------------------------------------------------

let offline = { status: null, installing: true };
let offlineChanged = () => {};
let offlineFaultLogged = false;

watchOffline((status, installing) => {
  offline = { status, installing };
  offlineChanged();
  const [kind, text] = status === 'ready' ? ['ok', 'Ready offline']
    : status === 'unsupported' ? ['bad', 'No offline support']
      : installing ? ['warn', 'Saving offline copy…'] : ['warn', 'Not ready offline (S04)'];
  $('offline').className = `badge badge-${kind}`;
  $('offline').textContent = text;
  if (status === 'incomplete' && !installing && !offlineFaultLogged) {
    // Workers pass through short in-between states; report only one that lasts.
    setTimeout(() => {
      if (offline.status !== 'incomplete' || offline.installing || offlineFaultLogged) return;
      offlineFaultLogged = true;
      log.add('S04', 'the browser could not store every file');
    }, 3000);
  }
});

/** The offline status once a first installation has finished, waiting a few seconds at most. */
async function settledOfflineStatus() {
  const limit = Date.now() + 8000;
  while (offline.installing && offline.status !== 'ready' && Date.now() < limit) {
    await new Promise((resolve) => {
      offlineChanged = resolve;
      setTimeout(resolve, 500);
    });
  }
  return offlineStatus();
}

siteVersion().then((found) => {
  version = found ? found.slice(0, 8) : null;
  $('version').textContent = version ?? 'unknown';
  showCodes();
});

// ---- Running ----------------------------------------------------------------------

const spectrum = createSpectrumView($('spectrum'), (text) => { $('peak').textContent = text; });
const slots = createSlotView($('slots'));
const starters = ['run-all', 'run-loop', 'run-env', 'listen', 'record', 'path', 'level',
  'link-listen', 'link-send', 'link-profiles', 'link-band', 'net-host', 'net-join', 'net-profile'].map($);

const runner = new TestRunner({
  openAudio,
  openStation,
  onSlot(message, self) {
    if (message === null) {
      slots.clear();
      $('slots-panel').hidden = true;
      return;
    }
    $('slots-panel').hidden = false;
    slots.push(message, self);
  },
  log,
  keepAwake,
  collect: async (session) =>
    collectEnv({ nav: navigator, win: window, session, offline: await settledOfflineStatus() }),
  isHidden: () => document.visibilityState === 'hidden',
  askTap(message, action, label = 'Tap to continue') {
    $('tap').hidden = message === null;
    if (message === null) return;
    $('tap').textContent = label;
    showProgress({ message, fraction: 0 });
    $('tap').onclick = () => {
      $('tap').hidden = true;
      action(); // directly in the tap, which iOS requires
    };
    $('tap').focus();
  },
  onResult: showResult,
  onProgress: showProgress,
  onAudio: spectrum.push,
});

function showProgress(state) {
  const running = state !== null;
  $('dock').hidden = !running;
  document.body.classList.toggle('running', running);
  for (const control of starters) control.disabled = running;
  if (!running) {
    $('stop').disabled = false;
    return;
  }
  if (!$('stop').disabled && $('message').textContent !== state.message) $('message').textContent = state.message;
  const percent = Math.round(state.fraction * 100);
  $('bar').setAttribute('aria-valuenow', percent);
  $('bar').firstElementChild.style.width = `${percent}%`;
}

const chosenPath = () => Number($('path').value);

$('run-all').onclick = () => runner.runAll(paths);
$('run-env').onclick = () => runner.runEnv();
$('run-loop').onclick = () => runner.runLoop(chosenPath(), $('level').value === '' ? null : Number($('level').value));
$('link-listen').onclick = () => runner.linkListen(chosenPath());
$('link-send').onclick = () => runner.linkSend(chosenPath(), {
  profileIds: [...$('link-profiles').value].map(Number), testBand: $('link-band').checked,
});
$('net-host').onclick = () => runner.netHost(chosenPath(), Number($('net-profile').value));
$('net-join').onclick = () => runner.netJoin(chosenPath());
$('listen').onclick = () => runner.listen(chosenPath());
$('stop').onclick = () => {
  $('message').textContent = 'Stopping…';
  $('stop').disabled = true;
  runner.stop();
};
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') runner.interrupt('the page was hidden');
});
window.addEventListener('pagehide', () => runner.stop());

$('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('codes').textContent);
    $('copy').textContent = 'Copied';
  } catch {
    getSelection().selectAllChildren($('codes'));
    $('copy').textContent = 'Selected: use Copy in the menu';
  }
  setTimeout(() => { $('copy').textContent = 'Copy all'; }, 3000);
};

// ---- Recording ----------------------------------------------------------------------

let recordingUrl = null;

$('record').onclick = () => runner.record(chosenPath(), (samples, sampleRate) => {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const file = new File([encodeWav(samples, sampleRate)], `ultrasonic-${stamp}.wav`, { type: 'audio/wav' });
  if (recordingUrl) URL.revokeObjectURL(recordingUrl);
  recordingUrl = URL.createObjectURL(file);
  $('save').href = recordingUrl;
  $('save').download = file.name;
  $('save').hidden = false;
  // On iOS the share sheet is the dependable way to save, above all in the home-screen app.
  $('share').hidden = !navigator.canShare?.({ files: [file] });
  $('share').onclick = () => navigator.share({ files: [file] }).catch(() => {}); // closing the sheet rejects
});

// ---- Setting up ---------------------------------------------------------------------

for (const id of paths) $('path').append(new Option(`${id}: ${pathName(id)}`, id));
$('level').append(new Option('Search upwards from \u221224 dB', ''));
for (const db of ALL_LEVELS) $('level').append(new Option(formatLevel(db), db));
const showPathNote = () => {
  const missing = AUDIO_PATHS.filter((p) => !paths.includes(p.id)).map((p) => p.id);
  $('path-note').textContent = AUDIO_PATHS.find((p) => p.id === chosenPath()).description +
    (missing.length ? ` This browser does not support path ${missing.join(' or ')}.` : '');
};
$('path').onchange = showPathNote;
showPathNote();

document.documentElement.setAttribute('data-ready', '1');
