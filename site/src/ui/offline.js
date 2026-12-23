// SPDX-License-Identifier: GPL-3.0-or-later
// Page side of the offline cache (site/sw.js).

const ROOT = new URL("../../", import.meta.url).href;
const REPLY_TIMEOUT_MS = 10000;

const supported = (g) => Boolean(g.navigator?.serviceWorker && g.caches);

/**
 * Register the service worker for the whole site. Does nothing where unsupported or refused.
 * @param {object} [globals] injectable for tests
 * @returns {Promise<ServiceWorkerRegistration|null>}
 */
export async function registerOffline(globals = globalThis) {
  if (!supported(globals)) return null;
  try {
    return await globals.navigator.serviceWorker.register(new URL("sw.js", ROOT).href, {
      scope: ROOT,
      updateViaCache: "none", // also re-check precache.js past the HTTP cache
    });
  } catch {
    return null; // e.g. not a secure context, private browsing
  }
}

async function ownRegistration(globals) {
  const registration = await globals.navigator.serviceWorker.getRegistration(ROOT);
  // Before ours exists, this can return a parent scope belonging to another project.
  return registration?.scope === ROOT ? registration : null;
}

/**
 * "ready" only if an active worker confirms that every listed file is in its cache.
 * @param {object} [globals] injectable for tests
 * @param {number} [timeoutMs] how long to wait for the worker's answer
 * @returns {Promise<"ready"|"incomplete"|"unsupported">}
 */
export async function offlineStatus(globals = globalThis, timeoutMs = REPLY_TIMEOUT_MS) {
  if (!supported(globals)) return "unsupported";
  try {
    const worker = (await ownRegistration(globals))?.active;
    if (!worker) return "incomplete";
    return (await ask(worker, "status", globals, timeoutMs)) === "ready" ? "ready" : "incomplete";
  } catch {
    return "incomplete";
  }
}

/** The worker's answer to a one-word question, or null if none came in time. */
function ask(worker, question, globals, timeoutMs) {
  const channel = new (globals.MessageChannel ?? MessageChannel)();
  return new Promise((resolve) => {
    const done = (answer) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(answer);
    };
    const timer = setTimeout(done, timeoutMs, null);
    channel.port1.onmessage = (event) => done(event.data);
    worker.postMessage(question, [channel.port2]);
  });
}

/**
 * Identifies the version of the files this page is running: the version in precache.js.
 * @param {object} [globals] injectable for tests
 * @param {number} [timeoutMs]
 * @returns {Promise<string|null>} null if unknown
 */
export async function siteVersion(globals = globalThis, timeoutMs = 3000) {
  try {
    // A controlled page got its files from that worker's cache, which can be older than the server's.
    const worker = globals.navigator?.serviceWorker?.controller;
    if (worker) return await ask(worker, "version", globals, timeoutMs);
    const text = await (await globals.fetch(new URL("precache.js", ROOT).href, { cache: "no-cache" })).text();
    return text.match(/"version":\s*"([0-9a-f]+)"/)?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * Register, then report the status now and whenever it may have changed.
 * @param {(status: "ready"|"incomplete"|"unsupported", installing: boolean) => void} onStatus
 * @param {object} [globals] injectable for tests
 */
export async function watchOffline(onStatus, globals = globalThis) {
  let latest = 0;
  let registration = null;
  const check = async () => {
    const mine = ++latest;
    const status = await offlineStatus(globals);
    if (mine === latest) {
      onStatus(status, Boolean(registration?.installing || registration?.waiting));
    }
  };
  const follow = (worker) => worker?.addEventListener("statechange", check);

  registration = await registerOffline(globals);
  if (registration) {
    registration.addEventListener("updatefound", () => {
      follow(registration.installing);
      check();
    });
    follow(registration.installing);
    follow(registration.waiting);
    follow(registration.active);
    globals.document?.addEventListener("visibilitychange", check);
  }
  await check();
}
