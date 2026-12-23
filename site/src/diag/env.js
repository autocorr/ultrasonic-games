// SPDX-License-Identifier: GPL-3.0-or-later
// Collects the values of the ENV report. Everything is passed in, so it runs in Node.

function detectOs(ua, touchPoints) {
  if (/Android/.test(ua)) return "android";
  if (/iPhone|iPad|iPod/.test(ua)) return "ios";
  // iPadOS asks for desktop sites by claiming to be a Mac; no Mac has a touch screen.
  if (/Macintosh/.test(ua)) return touchPoints > 1 ? "ios" : "desktop";
  if (/Windows|Linux|X11|CrOS/.test(ua)) return "desktop";
  return "other";
}

function detectEngine(ua, os) {
  if (os === "ios") return "webkit"; // every iOS browser is normally built on it
  if (/Gecko\/\d/.test(ua)) return "gecko"; // others only say "like Gecko"
  if (/Chrome\/|Chromium\//.test(ua)) return "chromium";
  if (/AppleWebKit\//.test(ua)) return "webkit";
  return "other";
}

function majorVersion(ua, os, engine) {
  const find = (re) => {
    const m = ua.match(re);
    return m ? Number(m[1]) : null;
  };
  if (engine === "gecko") return find(/Firefox\/(\d+)/) ?? find(/rv:(\d+)/);
  if (engine === "chromium") return find(/(?:Chrome|Chromium)\/(\d+)/);
  if (engine !== "webkit") return null;
  const own = find(/(?:FxiOS|CriOS|EdgiOS)\/(\d+)/) ?? find(/Version\/(\d+)/);
  if (own !== null || os !== "ios") return own;
  // Home-screen apps omit "Version/". Safari 26 froze the OS token at 18, so from 18 up it proves nothing.
  const system = find(/ OS (\d+)_/);
  return system !== null && system < 18 ? system : null;
}

/** True only if the track says the processing is off; null if it says nothing. */
const reportedOff = (setting) => (setting === undefined || setting === null ? null : setting === false);

const known = (v) => (Number.isFinite(v) ? v : null);

/**
 * @param {{nav: any, win: any, session?: any, offline?: "ready"|"incomplete"|"unsupported"|boolean|null}} sources
 *   `nav` and `win` are navigator and window; `session` is an open AudioSession, or null;
 *   `offline` is the resolved result of offlineStatus().
 * @returns {Record<string, any>} values for encodeReport("ENV", …); null means not measured
 */
export function collectEnv({ nav, win, session = null, offline = null }) {
  const ua = nav.userAgent ?? "";
  const os = detectOs(ua, nav.maxTouchPoints ?? 0);
  const engine = detectEngine(ua, os);
  const track = session?.trackSettings;
  const displayMode = (mode) => Boolean(win.matchMedia?.(`(display-mode: ${mode})`)?.matches);

  return {
    os,
    engine,
    version: majorVersion(ua, os, engine),
    // localhost is a secure context too, and that is what the audio APIs require.
    https: typeof win.isSecureContext === "boolean" ? win.isSecureContext : win.location?.protocol === "https:",
    mic: typeof nav.mediaDevices?.getUserMedia === "function",
    worklet: typeof win.AudioWorkletNode === "function",
    offline: offline === null ? null : offline === true || offline === "ready",
    audioSession: Boolean(nav.audioSession),
    setSinkId: typeof win.HTMLMediaElement?.prototype?.setSinkId === "function",
    wakeLock: Boolean(nav.wakeLock),
    installed: nav.standalone === true || displayMode("standalone") || displayMode("minimal-ui"),
    ecOff: reportedOff(track?.echoCancellation),
    nsOff: reportedOff(track?.noiseSuppression),
    contextRate: known(session?.sampleRate),
    micRate: known(track?.sampleRate),
    baseLatencyMs: known(session?.baseLatencyMs),
    outputLatencyMs: known(session?.outputLatencyMs),
  };
}
