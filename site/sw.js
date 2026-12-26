// SPDX-License-Identifier: GPL-3.0-or-later
// Offline cache (classic worker). Every file is cached under one version, or none is.
// No skipWaiting: an update takes over only once no page is using the old version.
// Older Safari notices an update only if this file itself changes, so the build stamps the version here.
// Version: d27204c82d4423d2
importScripts("precache.js");

const SCOPE = self.registration.scope;
// github.io origins are shared between projects, so only caches with this prefix are ours.
const PREFIX = `ultrasonic-games:${SCOPE}:`;
const CACHE = PREFIX + self.PRECACHE.version;
const FILES = new Map(
  self.PRECACHE.files.map((f) => [new URL(f.url, SCOPE).href, f.integrity]),
);

/** Fetch one listed file past the HTTP cache; throws unless it is exactly the listed content. */
async function fetchListed(url) {
  const response = await fetch(url, { cache: "reload", integrity: FILES.get(url) });
  if (!response.ok) throw new Error(`${response.status} for ${url}`);
  return response;
}

async function install() {
  const existed = await caches.has(CACHE);
  try {
    const urls = [...FILES.keys()];
    const responses = await Promise.all(urls.map(fetchListed));
    const cache = await caches.open(CACHE);
    await Promise.all(urls.map((url, i) => cache.put(url, responses[i])));
  } catch (error) {
    if (!existed) await caches.delete(CACHE);
    throw error;
  }
}

async function activate() {
  for (const name of await caches.keys()) {
    if (name.startsWith(PREFIX) && name !== CACHE) await caches.delete(name);
  }
  // So the page that installed us can load further modules offline without a reload.
  await self.clients.claim();
}

/** "ready" only if every listed file is in the cache. Tries to restore any the browser dropped. */
async function status() {
  const cache = await caches.open(CACHE);
  let complete = true;
  for (const url of FILES.keys()) {
    if (await cache.match(url, { ignoreVary: true })) continue;
    try {
      await cache.put(url, await fetchListed(url));
    } catch {
      complete = false;
    }
  }
  return complete ? "ready" : "incomplete";
}

async function respond(request) {
  const url = new URL(request.url);
  url.search = "";
  url.hash = "";
  if (url.pathname.endsWith("/")) url.pathname += "index.html";
  if (!FILES.has(url.href)) return fetch(request);
  const cache = await caches.open(CACHE);
  const hit = await cache.match(url.href, { ignoreVary: true });
  if (hit) return hit;
  // Evicted. Accept only this version's content, never a newer file among older ones.
  const response = await fetchListed(url.href);
  await cache.put(url.href, response.clone()).catch(() => {});
  return response;
}

self.addEventListener("install", (event) => event.waitUntil(install()));
self.addEventListener("activate", (event) => event.waitUntil(activate()));
self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method === "GET" && request.url.startsWith(SCOPE)) {
    event.respondWith(respond(request));
  }
});
self.addEventListener("message", (event) => {
  const port = event.ports[0];
  if (!port) return;
  if (event.data === "version") port.postMessage(self.PRECACHE.version);
  if (event.data !== "status") return;
  event.waitUntil(
    status().then(
      (result) => port.postMessage(result),
      () => port.postMessage("incomplete"),
    ),
  );
});
