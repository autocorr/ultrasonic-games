// SPDX-License-Identifier: GPL-3.0-or-later
// Keeps the screen on during a session, where the browser allows it.

/**
 * Hold a screen wake lock until release(). The browser drops the lock when the page is hidden,
 * so it is requested again when the page returns.
 * @param {{navigator?: object, document?: object}} [globals] injectable for tests
 * @returns {Promise<{held: () => boolean, release: () => Promise<void>}>} never rejects
 */
export async function keepAwake(globals = globalThis) {
  const api = globals.navigator?.wakeLock;
  const doc = globals.document;
  let sentinel = null;
  let pending = null;
  let released = false;

  const acquire = () => {
    if (!api || released || (sentinel && !sentinel.released)) return pending;
    pending ??= api
      .request("screen")
      .then(async (lock) => {
        if (released) await lock.release();
        else sentinel = lock;
      })
      .catch(() => {}) // hidden page, low battery: try again when next visible
      .finally(() => (pending = null));
    return pending;
  };
  const onVisible = () => {
    if (doc.visibilityState === "visible") acquire();
  };

  doc?.addEventListener("visibilitychange", onVisible);
  await acquire();

  return {
    held: () => Boolean(sentinel && !sentinel.released),
    async release() {
      released = true;
      doc?.removeEventListener("visibilitychange", onVisible);
      const lock = sentinel;
      sentinel = null;
      await lock?.release().catch(() => {});
    },
  };
}
