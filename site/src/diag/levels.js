// SPDX-License-Identifier: GPL-3.0-or-later
// Transmit levels, in dB below the 0.7 peak (architecture sections 4.1 and 9).

/** Levels that LOOP and LINK try in turn. */
export const SEARCH_LEVELS = Object.freeze([-24, -18, -12, -6, 0]);
/** Every level the app can use, quietest first. */
export const ALL_LEVELS = Object.freeze(Array.from({ length: 11 }, (_, i) => 3 * i - 30 || 0));

/** "−18 dB", with a true minus sign. */
export const formatLevel = (db) => `${db < 0 ? '\u2212' : ''}${Math.abs(db)} dB`;
