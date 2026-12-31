// SPDX-License-Identifier: GPL-3.0-or-later
// Diagnostic report codes, architecture section 9.1. Pure JavaScript: used by the page and by Node.

/** Crockford base 32: index is the 5-bit value. */
export const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Format version of new codes. LINK has changed twice; its older codes still decode. */
const VERSION = "A";
const LINK_VERSION = "C";
/** Value of `Z`: not measured (all five bits set in a feature mask). */
const UNMEASURED = 31;
/** Two-character form of `ZZ`, used for "not measured" in two-character integers. */
const UNMEASURED_WIDE = 1023;

/** Thrown for any code or value that cannot be encoded or decoded. */
export class ReportError extends Error {
  constructor(message) {
    super(message);
    this.name = "ReportError";
  }
}

// ---- Schema ---------------------------------------------------------------

/** A measured number: divided by `step`, rounded, limited to 0..30. A negative step is for dBFS.
 * `down` rounds down instead, so that a decoded SNR never overstates the signal. `base` is the value of 0. */
const num = (key, label, step, unit, opts = {}) => ({ kind: "num", key, label, step, unit, ...opts });
const nums = (key, step, unit, labels, opts) =>
  labels.map((label, index) => ({ ...num(key, label, step, unit, opts), index, size: labels.length }));
/** A small exact integer in [min, max]. */
const int = (key, label, min, max) => ({ kind: "int", key, label, min, max, unit: "" });
/** A count, which stops at 30 instead of being rejected. */
const count = (key, label) => ({ ...int(key, label, 0, 30), saturates: true });
/** A two-character plain integer. */
const wide = (key, label, max) => ({ kind: "wide", key, label, max, unit: "" });
const oneOf = (key, label, names, unit = "") => ({ kind: "enum", key, label, names, unit });
const mask = (bits) => ({ kind: "mask", bits: bits.map(([key, label]) => ({ key, label })) });

const RATES = ["other", 48000, 44100, 16000, 24000, 96000];
const PROFILE = { kind: "profile", names: ["N", "R", "W", "E"] };
/** LINK adds 16 if quieter levels were not measured, so that a lower one might pass too. */
const LINK_PROFILE = { ...PROFILE, late: true };
const PATH = int("path", "Audio path", 0, 3);
/** LINK sends both paths in one character: the listener's plus 4 times the sender's. */
const PATHS = { kind: "paths" };
/** Transmit level: 0 dB is the loudest the app may send, -30 dB the quietest (section 4.1). */
const LEVEL = num("levelDb", "Transmit level", -3, "dB", { min: -30, max: 0 });

const SCHEMA = {
  ENV: {
    number: 1,
    fields: [
      oneOf("os", "Operating system", ["other", "ios", "android", "desktop"]),
      oneOf("engine", "Browser engine", ["other", "webkit", "chromium", "gecko"]),
      wide("version", "Browser major version", UNMEASURED_WIDE - 1),
      mask([["https", "HTTPS"], ["mic", "Microphone API"], ["worklet", "Audio worklet"],
        ["offline", "Offline cache active"], ["audioSession", "Audio session API"]]),
      mask([["setSinkId", "setSinkId"], ["wakeLock", "Wake lock"], ["installed", "Installed app"],
        ["ecOff", "Echo cancellation reported off"], ["nsOff", "Noise suppression reported off"]]),
      oneOf("contextRate", "Audio context rate", RATES, "Hz"),
      oneOf("micRate", "Microphone rate", RATES, "Hz"),
      num("baseLatencyMs", "Base latency", 10, "ms"),
      num("outputLatencyMs", "Output latency", 10, "ms"),
    ],
  },
  LOOP: {
    number: 2,
    fields: [
      PATH,
      LEVEL,
      ...nums("snrDb", 3, "dB", ["15", "16", "17", "17.5", "18", "18.5", "19", "19.5", "20"]
        .map((f) => `SNR at ${f} kHz`), { signed: true, down: true }),
      num("delayMs", "Loopback delay", 20, "ms"),
      num("delayVarMs", "Delay variation", 1, "ms"),
      num("noiseFloorDbfs", "Noise floor", -4, "dBFS", { signed: true }),
      { kind: "flag", key: "clipped", label: "Clipped samples", unit: "" },
    ],
  },
  LINK: {
    number: 3,
    version: LINK_VERSION,
    fields: [
      LINK_PROFILE,
      PATHS,
      LEVEL,
      wide("lost", "Frames lost of 64", 64),
      num("rawBerPct", "Raw bit errors", 1, "%"),
      num("snrMedianDb", "Median SNR", 2, "dB", { signed: true, down: true, base: -10 }),
      num("snrP10Db", "10th-percentile SNR", 2, "dB", { signed: true, down: true, base: -10 }),
      num("delaySpreadMs", "Delay spread", 2, "ms"),
      // Section 9.1 limits numbers to 0..30, so only the size of the offset fits, not its sign.
      num("freqOffsetHz", "Frequency offset (size only)", 5, "Hz", { magnitude: true }),
    ],
  },
  NET: {
    number: 4,
    fields: [
      PROFILE,
      int("slot", "Own slot", 0, 5),
      int("players", "Players", 1, 6),
      ...nums("lossPct", 4, "%", [0, 1, 2, 3, 4, 5].map((i) => `Loss from slot ${i}`)),
      num("txErrorMs", "Worst transmit timing error", 1, "ms"),
      num("latencyMedianMs", "Median latency", 100, "ms"),
      num("latencyP95Ms", "95th-percentile latency", 100, "ms"),
      count("recalibrations", "Recalibrations"),
      count("underruns", "Underruns"),
    ],
  },
  GAME: {
    number: 5,
    fields: [
      int("gameId", "Game", 0, 15),
      wide("matchNumber", "Match number", 255),
      wide("seconds", "Length in seconds", UNMEASURED_WIDE - 1),
      oneOf("ending", "How it ended", ["unknown", "playing", "won", "lost", "draw", "no winner", "left", "host left", "lost touch", "crashed", "sound lost"]),
      PROFILE,
      int("slot", "Own slot", 0, 5),
      int("players", "Players", 1, 6),
      ...nums("lossPct", 2, "%", [0, 1, 2, 3, 4, 5].map((i) => `Missed from slot ${i}`)),
      ...nums("missedPct", 2, "%", [0, 1, 2, 3, 4, 5].map((i) => `Missed by slot ${i}`)),
      LEVEL,
      num("snrDb", "Weakest median SNR", 2, "dB", { signed: true, down: true, base: -10 }),
      num("silenceS", "Longest silence heard", 0.5, "s"),
      num("silenceOfUsS", "Longest time not heard", 0.5, "s"),
      count("recalibrations", "Recalibrations"),
      count("underruns", "Underruns"),
    ],
  },
};
/** Older formats that can still be read. */
const OLD_FIELDS = {
  // C has the fields of B, but the receiver copes with echo better, so results do not compare.
  LINK: { B: SCHEMA.LINK.fields, A: SCHEMA.LINK.fields.map((f) => (f.late ? PROFILE : f.base ? { ...f, base: 0 } : f)) },
};
const widthOf = (f) => (f.kind === "wide" ? 2 : 1);
const keysOf = (f) => (f.kind === "mask" ? f.bits.map((b) => b.key)
  : f.kind === "profile" ? ["profile", "testBand", ...(f.late ? ["startMissed"] : [])] : f.kind === "paths" ? ["path", "senderPath"] : [f.key]);
/** Total characters in a code for a test: test, version, fields, two check characters. */
const lengthOf = (fields) => 4 + fields.reduce((n, f) => n + widthOf(f), 0);

// ---- CRC ------------------------------------------------------------------

/**
 * CRC-10, polynomial 0x233, initial value 0, no reflection, no final XOR, over 5-bit values MSB first.
 * @param {number[]} symbols values 0..31
 * @returns {number} 0..1023
 */
export function crc10(symbols) {
  let crc = 0;
  for (const symbol of symbols) {
    for (let bit = 4; bit >= 0; bit--) {
      const feedback = ((crc >> 9) ^ (symbol >> bit)) & 1;
      crc = (crc << 1) & 0x3ff;
      if (feedback) crc ^= 0x233;
    }
  }
  return crc;
}

// ---- Encoding -------------------------------------------------------------

const missing = (v) => v === null || v === undefined || Number.isNaN(v);

function number(v, key) {
  if (typeof v === "boolean") return Number(v);
  if (typeof v !== "number") throw new ReportError(`${key}: expected a number, got ${JSON.stringify(v)}`);
  return v;
}

function integerIn(v, min, max, key) {
  const n = number(v, key);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ReportError(`${key}: ${n} is not a whole number from ${min} to ${max}`);
  }
  return n;
}

function encodeField(f, values) {
  if (f.kind === "mask") {
    return [f.bits.reduce((m, { key }, i) => (!missing(values[key]) && values[key] ? m | (1 << i) : m), 0)];
  }
  if (f.kind === "profile") {
    const { profile, testBand } = values;
    if (missing(profile)) return [UNMEASURED];
    const p = f.names.indexOf(profile);
    if (p < 0) throw new ReportError(`profile: ${JSON.stringify(profile)} is not one of ${f.names.join(", ")}`);
    return [p + (testBand ? 8 : 0) + (f.late && values.startMissed ? 16 : 0)];
  }
  if (f.kind === "paths") {
    if (missing(values.path) && missing(values.senderPath)) return [UNMEASURED];
    return [integerIn(values.path, 0, 3, "path") + 4 * integerIn(values.senderPath, 0, 3, "senderPath")];
  }

  let v = values[f.key];
  if (f.index !== undefined && !missing(v)) {
    if (v.length !== f.size) throw new ReportError(`${f.key}: expected ${f.size} entries, got ${v.length}`);
    v = v[f.index];
  }
  if (missing(v)) return f.kind === "wide" ? [31, 31] : [UNMEASURED];

  switch (f.kind) {
    case "num": {
      const x = number(v, f.key);
      if (x < f.min || x > f.max) throw new ReportError(`${f.key}: ${x} is not from ${f.min} to ${f.max}`);
      const q = (f.down ? Math.floor : Math.round)(((f.magnitude ? Math.abs(x) : x) - (f.base ?? 0)) / f.step);
      return [Math.min(30, Math.max(0, q))];
    }
    case "int":
      return [f.saturates
        ? Math.min(30, integerIn(v, 0, Infinity, f.key))
        : integerIn(v, f.min, f.max, f.key)];
    case "wide": {
      const n = integerIn(v, 0, f.max, f.key);
      return [n >> 5, n & 31];
    }
    case "enum": {
      const i = f.names.indexOf(v);
      if (i >= 0) return [i];
      // An unlisted sample rate is "other"; an unlisted name is a bug.
      if (f.names === RATES && typeof v === "number") return [0];
      throw new ReportError(`${f.key}: ${JSON.stringify(v)} is not one of ${f.names.join(", ")}`);
    }
    case "flag": // a boolean, or a count of clipped samples
      return [number(v, f.key) > 0 ? 1 : 0];
  }
}

const group = (text) => text.match(/.{1,4}/g).join("-");

/**
 * Builds a report code, grouped in fours. Null, undefined or NaN mean "not measured";
 * an unmeasured feature flag is sent as absent because the mask has no other way to say it.
 * @param {"ENV"|"LOOP"|"LINK"|"NET"|"GAME"|number} test name or test number
 * @param {Record<string, any>} values keys as in the schema
 * @returns {string}
 * @throws {ReportError} on a value that does not fit, or a key the test does not have
 */
export function encodeReport(test, values) {
  const name = typeof test === "number" ? Object.keys(SCHEMA)[test - 1] : test;
  if (!Object.keys(SCHEMA).includes(name)) throw new ReportError(`unknown test ${JSON.stringify(test)}`);
  const spec = SCHEMA[name];
  const known = spec.fields.flatMap(keysOf);
  const stray = Object.keys(values).filter((key) => !known.includes(key));
  if (stray.length) throw new ReportError(`${name} has no value named ${stray.join(", ")}`);
  const symbols = [spec.number, ALPHABET.indexOf(spec.version ?? VERSION)];
  for (const f of spec.fields) symbols.push(...encodeField(f, values));
  const crc = crc10(symbols);
  symbols.push(crc >> 5, crc & 31);
  return group(symbols.map((s) => ALPHABET[s]).join(""));
}

// ---- Decoding -------------------------------------------------------------

/** Cleans up a hand-typed code: separators dropped, upper case, O read as 0, I and L as 1. */
function normalise(text) {
  return String(text)
    .replace(/[\s\-_\u2010-\u2015\u2212]/g, "")
    .toUpperCase()
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
}

function decodeField(f, symbols, out) {
  const [s] = symbols;
  const add = (key, label, value, unit = "", extra = {}, index) => {
    out.fields.push({ key: index === undefined ? key : `${key}[${index}]`, label, value, unit, ...extra });
    if (index === undefined) out.values[key] = value;
    else (out.values[key] ??= [])[index] = value;
  };
  const invalid = (label) => {
    throw new ReportError(`impossible value "${symbols.map((x) => ALPHABET[x]).join("")}" for ${label}: ` +
      "the code is mistyped or was made by a different version");
  };

  if (f.kind === "mask") {
    f.bits.forEach(({ key, label }, i) => add(key, label, Boolean(s & (1 << i))));
    return;
  }
  if (f.kind === "profile") {
    if (s === UNMEASURED) {
      add("profile", "Profile", null);
      add("testBand", "Test band T", null);
      if (f.late) add("startMissed", "Quieter levels not measured", null);
      return;
    }
    if ((s & 7) >= f.names.length || s >= (f.late ? 32 : 16)) invalid("Profile");
    add("profile", "Profile", f.names[s & 7]);
    add("testBand", "Test band T", Boolean(s & 8));
    if (f.late) add("startMissed", "Quieter levels not measured", Boolean(s & 16));
    return;
  }
  if (f.kind === "paths") {
    if (s >= 16 && s !== UNMEASURED) invalid("Audio paths");
    add("path", "Audio path", s === UNMEASURED ? null : s & 3);
    add("senderPath", "Sender's audio path", s === UNMEASURED ? null : s >> 2);
    return;
  }

  let value = null;
  const extra = {};
  if (f.kind === "wide") {
    const n = symbols[0] * 32 + symbols[1];
    if (n !== UNMEASURED_WIDE) {
      if (n > f.max) invalid(f.label);
      value = n;
    }
  } else if (s !== UNMEASURED) {
    if (f.kind === "num") {
      value = s * f.step + (f.base ?? 0) || 0; // no -0
      if (value < f.min) invalid(f.label);
      // The ends of the range also stand for everything beyond them.
      const low = f.step > 0 ? "atMost" : "atLeast";
      const high = f.step > 0 ? "atLeast" : "atMost";
      if (s === 30) extra.bound = high;
      else if (s === 0 && f.signed) extra.bound = low; // others cannot be negative
    } else if (f.kind === "int") {
      if (s < f.min || s > f.max) invalid(f.label);
      value = s;
      if (f.saturates && s === 30) extra.bound = "atLeast";
    } else if (f.kind === "enum") {
      if (s >= f.names.length) invalid(f.label);
      value = f.names[s];
    } else {
      if (s > 1) invalid(f.label);
      value = s === 1;
    }
  }
  add(f.key, f.label, value, f.unit, extra, f.index);
}

/**
 * Decodes a report code, forgiving case, spacing, missing hyphens and O/I/L look-alikes.
 * A field's `bound` ("atLeast" or "atMost") marks a value at the limit of what the code can carry.
 * @param {string} text
 * @returns {{test: string, version: string, code: string,
 *   fields: {key: string, label: string, value: any, unit: string, bound?: string}[],
 *   values: Record<string, any>}}
 * @throws {ReportError}
 */
export function decodeReport(text) {
  const clean = normalise(text);
  if (!clean) throw new ReportError("empty code");
  const symbols = Array.from(clean, (c, i) => {
    const v = ALPHABET.indexOf(c);
    if (v < 0) throw new ReportError(`bad character "${c}" at position ${i + 1} (not counting spaces and hyphens)`);
    return v;
  });
  if (symbols.length < 4) throw new ReportError(`wrong length: only ${symbols.length} characters`);

  const test = Object.keys(SCHEMA).find((name) => SCHEMA[name].number === symbols[0]);
  const version = clean[1];
  const n = symbols.length;
  const checkOk = crc10(symbols.slice(0, -2)) === symbols[n - 2] * 32 + symbols[n - 1];

  const current = SCHEMA[test]?.version ?? VERSION;
  const fields = version === current ? SCHEMA[test]?.fields : OLD_FIELDS[test]?.[version];
  if (!fields) {
    if (!checkOk) throw new ReportError("check failed: one or more characters are wrong (look at the first two)");
    throw new ReportError(test
      ? `unknown report version "${version}": this decoder reads version ${current}`
      : `unknown test number "${clean[0]}"`);
  }
  if (n !== lengthOf(fields)) {
    throw new ReportError(`wrong length: ${test} codes have ${lengthOf(fields)} characters, got ${n} ` +
      "(a character is missing or extra, or the first one is wrong)");
  }
  if (!checkOk) throw new ReportError("check failed: one or more characters are wrong");

  const out = { test, version, code: group(clean), fields: [], values: {} };
  let at = 2;
  for (const f of fields) {
    decodeField(f, symbols.slice(at, at + widthOf(f)), out);
    at += widthOf(f);
  }
  return out;
}
