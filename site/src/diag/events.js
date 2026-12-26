// SPDX-License-Identifier: GPL-3.0-or-later
// Event codes (architecture section 9.2) and the diagnostic event log. No DOM use.

const code = (title, hint) => Object.freeze({ title, hint });

/** Every event code with its meaning and one sentence on what to do. Codes are never reused. */
export const EVENT_CODES = Object.freeze({
  S01: code("Not HTTPS", "Open the site from its https:// address."),
  S02: code("No microphone API", "Update the browser, or try Firefox, Chrome or Safari."),
  S03: code("No audio worklet", "Update the browser to a current version."),
  S04: code("Offline cache incomplete", "Stay online and reload until the page says it is ready offline."),
  S05: code("Protocol version mismatch", "Have every phone reload the site while online, then reopen it."),
  S06: code("Modem worker did not start", "Update the browser, then reload the page."),
  A01: code("Microphone permission denied", "Allow the microphone for this site in the browser settings, then reload."),
  A02: code("No microphone found", "Unplug or unpair any headset, check the device has a microphone, and reload."),
  A03: code("Sample rate is not 48 kHz", "Disconnect external audio, update the browser, and reload."),
  A04: code("Audio processing could not be turned off", "Try another audio path or another browser."),
  A05: code("Audio interrupted or suspended", "Keep the page open and the screen on, then tap to resume."),
  A06: code("Microphone is silent", "Check that nothing covers the microphone and no other app is using it."),
  A07: code("Own transmission not heard", "Raise the media volume one step, take off the case, and try another audio path."),
  A08: code("Loopback delay changed", "Do not plug in or pair audio devices while playing."),
  A09: code("Microphone clipping", "Lower the media volume one step or move the phones farther apart."),
  A10: code("Audio underrun", "Close other apps and tabs, and turn off battery saving."),
  P01: code("Strong noise in the modem band", "Move away from the noise source or to a quieter place."),
  P02: code("Preambles heard, but frames fail", "Move closer, face the phones toward each other, and reduce noise."),
  P03: code("Weak signal", "Move the phones closer first, then raise the media volume one step."),
  P04: code("Frames from another session", "Move away from the other group or wait for it to finish."),
  P05: code("Echo longer than the guard", "Move away from hard walls or to a softer room."),
  L01: code("Another session is active nearby", "Join that session, or move out of its hearing."),
  L02: code("Join timed out", "Move closer to the host and try again."),
  L03: code("Player lost", "Bring that phone closer and make sure its page is still open."),
  L04: code("Two phones used one slot", "Leave and join again."),
  L05: code("Slot grid lost", "Move closer to the other players."),
  L06: code("Transmission skipped: too late", "Close other apps and tabs on this phone."),
  L07: code("Join refused", "Wait for the current match to end, or check that the session is not full."),
  G01: code("Match started late", "Move closer to the host before the next match."),
  G02: code("Phones reported different results", "Note every phone's event codes and report them."),
});

/** How many individual entries are kept; counts stay exact beyond this. */
const MAX_ENTRIES = 500;

/** A log of event codes: recent entries plus an exact count per code. */
export class EventLog {
  #counts = new Map();
  #now;

  /**
   * @param {{onChange?: (entry: object, log: EventLog) => void, now?: () => number}} [options]
   */
  constructor({ onChange = null, now = Date.now } = {}) {
    /** @type {{code: string, detail: any, time: number}[]} oldest first */
    this.entries = [];
    this.onChange = onChange;
    this.#now = now;
  }

  /**
   * @param {string} code a key of EVENT_CODES
   * @param {any} [detail]
   * @throws {Error} on an unknown code
   */
  add(code, detail) {
    if (!Object.keys(EVENT_CODES).includes(code)) throw new Error(`unknown event code: ${code}`);
    const entry = { code, detail, time: this.#now() };
    this.entries.push(entry);
    if (this.entries.length > MAX_ENTRIES) this.entries.shift();
    this.#counts.set(code, (this.#counts.get(code) ?? 0) + 1);
    this.onChange?.(entry, this);
  }

  /** Exact count per code, in order of first appearance. */
  get counts() {
    return new Map(this.#counts);
  }

  /** Counts in order of first appearance, e.g. "A07x3 P01"; empty string when nothing happened. */
  summary() {
    return Array.from(this.#counts, ([c, n]) => (n > 1 ? `${c}x${n}` : c)).join(" ");
  }
}
