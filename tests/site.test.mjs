// SPDX-License-Identifier: GPL-3.0-or-later
// The site shell: service worker, offline status, wake lock, local server, and site-wide rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { startServer } from "../tools/serve.mjs";
import { offlineStatus, registerOffline, siteVersion } from "../site/src/ui/offline.js";
import { keepAwake } from "../site/src/ui/wakelock.js";

const SITE = new URL("../site/", import.meta.url);
const SCOPE = "https://someone.github.io/ultrasonic-games/";
const sri = (s) => `sha256-${createHash("sha256").update(s).digest("base64")}`;

// ---- service worker, run against a fake origin ----

function fakeCaches() {
  const stores = new Map();
  const open = async (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const store = stores.get(name);
    return {
      match: async (url) => store.get(url)?.clone(),
      put: async (url, response) => void store.set(url, response),
      delete: async (url) => store.delete(url),
    };
  };
  return {
    stores,
    open,
    has: async (name) => stores.has(name),
    keys: async () => [...stores.keys()],
    delete: async (name) => stores.delete(name),
  };
}

/** Load sw.js as one deployed version. `server` maps path to the content currently served. */
async function loadWorker({ version, files, server, caches = fakeCaches() }) {
  const listeners = {};
  const fetched = [];
  const calls = { claimed: 0, skipped: 0 };
  const context = {
    URL,
    caches,
    importScripts: () => {
      context.PRECACHE = {
        version,
        files: Object.entries(files).map(([url, body]) => ({ url, integrity: sri(body) })),
      };
    },
    fetch: async (input, options = {}) => {
      const url = typeof input === "string" ? input : input.url;
      fetched.push({ url, options });
      const body = server[url.slice(SCOPE.length)];
      if (body === undefined) return new Response("no", { status: 404 });
      if (options.integrity && options.integrity !== sri(body)) throw new TypeError("integrity");
      return new Response(body);
    },
    registration: { scope: SCOPE },
    clients: { claim: async () => void calls.claimed++ },
    skipWaiting: () => calls.skipped++,
    addEventListener: (type, fn) => (listeners[type] = fn),
  };
  context.self = context;
  vm.runInNewContext(await readFile(new URL("sw.js", SITE), "utf8"), context);
  const dispatch = async (type, event = {}) => {
    let work;
    listeners[type]({ ...event, waitUntil: (p) => (work = p), respondWith: (p) => (work = p) });
    return work;
  };
  const get = async (path, method = "GET") => {
    const response = await dispatch("fetch", { request: { url: new URL(path, SCOPE).href, method } });
    return response?.text();
  };
  const status = async () => {
    let answer;
    await dispatch("message", { data: "status", ports: [{ postMessage: (m) => (answer = m) }] });
    return answer;
  };
  const ask = async (question) => {
    let answer;
    await dispatch("message", { data: question, ports: [{ postMessage: (m) => (answer = m) }] });
    return answer;
  };
  return { caches, fetched, calls, dispatch, get, status, ask, cache: `ultrasonic-games:${SCOPE}:${version}` };
}

const V1 = { "index.html": "home v1", "src/app.js": "app v1" };
const V2 = { "index.html": "home v2", "src/app.js": "app v2" };
const deploy = (version, files, extra = {}) =>
  loadWorker({ version, files, server: { ...files }, ...extra });

test("install caches every file past the HTTP cache, then serves it with the network gone", async () => {
  const server = { ...V1 };
  const sw = await loadWorker({ version: "1", files: V1, server });
  await sw.dispatch("install");
  assert.ok(sw.fetched.every((f) => f.options.cache === "reload" && f.options.integrity));
  await sw.dispatch("activate");
  delete server["index.html"];
  delete server["src/app.js"];
  assert.equal(await sw.get(""), "home v1");
  assert.equal(await sw.get("index.html?from=homescreen"), "home v1");
  assert.equal(await sw.get("src/app.js"), "app v1");
  assert.equal(await sw.status(), "ready");
  assert.equal(await sw.ask("version"), "1");
  assert.equal(sw.calls.skipped, 0);
});

test("a half-propagated deploy is not installed and leaves the old version alone", async () => {
  const caches = fakeCaches();
  const old = await deploy("1", V1, { caches });
  await old.dispatch("install");
  const mixed = { "index.html": "home v2", "src/app.js": "app v1" };
  const next = await loadWorker({ version: "2", files: V2, server: mixed, caches });
  await assert.rejects(next.dispatch("install"));
  assert.deepEqual(await caches.keys(), [old.cache]);
  assert.equal(await old.get("index.html"), "home v1");
});

test("a missing file fails the install", async () => {
  const sw = await loadWorker({ version: "1", files: V1, server: { "index.html": "home v1" } });
  await assert.rejects(sw.dispatch("install"));
  assert.deepEqual(await sw.caches.keys(), []);
});

test("activation deletes only this app's old caches, not those of others on the origin", async () => {
  const caches = fakeCaches();
  const others = [
    "other-project-v1",
    `ultrasonic-games:${SCOPE}fork/:1`,
    "ultrasonic-games:https://someone.github.io/copy/:1",
  ];
  for (const name of others) await caches.open(name);
  await (await deploy("1", V1, { caches })).dispatch("install");
  const next = await deploy("2", V2, { caches });
  await next.dispatch("install");
  await next.dispatch("activate");
  assert.deepEqual((await caches.keys()).sort(), [...others, next.cache].sort());
  assert.equal(next.calls.claimed, 1);
});

test("requests outside the scope or not GET are left to the browser", async () => {
  const sw = await deploy("1", V1);
  await sw.dispatch("install");
  assert.equal(await sw.get("https://someone.github.io/another-project/index.html"), undefined);
  assert.equal(await sw.get("index.html", "POST"), undefined);
});

test("an evicted file is restored only with this version's content", async () => {
  const server = { ...V1 };
  const sw = await loadWorker({ version: "1", files: V1, server });
  await sw.dispatch("install");
  const store = sw.caches.stores.get(sw.cache);

  store.delete(`${SCOPE}src/app.js`);
  server["src/app.js"] = "app v2"; // newer deploy: must not be mixed in
  assert.equal(await sw.status(), "incomplete");
  await assert.rejects(sw.get("src/app.js"));

  server["src/app.js"] = "app v1";
  assert.equal(await sw.status(), "ready");
  assert.ok(store.has(`${SCOPE}src/app.js`));
});

// ---- page side ----

const ROOT = SITE.href;
function pageGlobals({ reply, scope = ROOT, active = true } = {}) {
  const worker = {
    postMessage: (_message, [port]) => reply !== undefined && port.postMessage(reply),
  };
  const registered = [];
  return {
    registered,
    caches: {},
    MessageChannel,
    navigator: {
      serviceWorker: {
        register: async (url, options) => (registered.push({ url, ...options }), {}),
        getRegistration: async () => ({ scope, active: active ? worker : null }),
      },
    },
  };
}

test("registers sw.js at the site root, and does nothing where unsupported", async () => {
  const g = pageGlobals();
  await registerOffline(g);
  assert.deepEqual(g.registered, [{ url: `${ROOT}sw.js`, scope: ROOT, updateViaCache: "none" }]);
  assert.equal(await registerOffline({ navigator: {} }), null);
  g.navigator.serviceWorker.register = async () => {
    throw new Error("SecurityError");
  };
  assert.equal(await registerOffline(g), null);
});

test("ready only when our own active worker says so", async () => {
  assert.equal(await offlineStatus(pageGlobals({ reply: "ready" })), "ready");
  assert.equal(await offlineStatus(pageGlobals({ reply: "incomplete" })), "incomplete");
  assert.equal(await offlineStatus(pageGlobals({ reply: "ready", active: false })), "incomplete");
  const parent = new URL("../", ROOT).href;
  assert.equal(await offlineStatus(pageGlobals({ reply: "ready", scope: parent })), "incomplete");
  assert.equal(await offlineStatus(pageGlobals(), 20), "incomplete", "no answer");
  assert.equal(await offlineStatus({ navigator: {} }), "unsupported");
});

test("the site version comes from the controlling worker, else from the served list", async () => {
  const g = pageGlobals({ reply: "abc123" });
  g.navigator.serviceWorker.controller = (await g.navigator.serviceWorker.getRegistration()).active;
  assert.equal(await siteVersion(g), "abc123");
  const list = await readFile(new URL("precache.js", SITE), "utf8");
  const version = list.match(/"version": "(.*?)"/)[1];
  assert.equal(await siteVersion({ navigator: {}, fetch: async () => new Response(list) }), version);
  const offline = async () => { throw new TypeError("offline"); };
  assert.equal(await siteVersion({ navigator: {}, fetch: offline }), null);
});

test("wake lock is taken again after the page returns, and not after release", async () => {
  const locks = [];
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const navigator = {
    wakeLock: {
      request: async () => {
        const lock = { released: false, release: async () => void (lock.released = true) };
        locks.push(lock);
        return lock;
      },
    },
  };
  const wake = await keepAwake({ navigator, document: doc });
  assert.equal(wake.held(), true);
  locks[0].released = true; // the browser drops it on hiding
  doc.dispatchEvent(new Event("visibilitychange"));
  await new Promise(setImmediate);
  assert.equal(locks.length, 2);
  await wake.release();
  assert.equal(locks[1].released, true);
  doc.dispatchEvent(new Event("visibilitychange"));
  await new Promise(setImmediate);
  assert.equal(locks.length, 2);
  assert.equal((await keepAwake({ navigator: {}, document: doc })).held(), false);
});

// ---- local server ----

function get(port, path) {
  return new Promise((resolve, reject) => {
    // http.request sends the path as written, so ".." reaches the server.
    request({ port, host: "127.0.0.1", path }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    })
      .on("error", reject)
      .end();
  });
}

test("serves site/ with correct types and nothing outside it", async (t) => {
  const server = await startServer({ port: 0, root: fileURLToPath(SITE) });
  t.after(() => server.close());
  const types = {
    "/": "text/html",
    "/sw.js": "text/javascript",
    "/src/ui/theme.css": "text/css",
    "/manifest.webmanifest": "application/manifest+json",
    "/icon.svg": "image/svg+xml",
  };
  for (const [path, type] of Object.entries(types)) {
    const res = await get(server.port, path);
    assert.equal(res.status, 200, path);
    assert.ok(res.headers["content-type"].startsWith(type), path);
  }
  for (const path of ["/../package.json", "/%2e%2e/package.json", "/src%2f..%2f..%2fpackage.json",
    "/..%5cpackage.json", "/nothing.js"]) {
    assert.equal((await get(server.port, path)).status, 404, path);
  }
  assert.equal((await get(server.port, "/%zz")).status, 400);
  assert.equal((await get(server.port, "//src")).headers.location, "/src/");
});

// ---- rules for everything in site/ ----

async function siteFiles() {
  const entries = await readdir(SITE, { recursive: true, withFileTypes: true });
  return Promise.all(
    entries
      .filter((e) => e.isFile())
      .map(async (e) => {
        const path = `${e.parentPath.replace(/\/$/, "")}/${e.name}`;
        return { path, name: e.name, text: await readFile(path, "utf8") };
      }),
  );
}

test("site files carry the license, use relative URLs and name no commercial game", async () => {
  for (const { path, name, text } of await siteFiles()) {
    if (name.endsWith(".png")) continue; // generated from tools/build-icons.mjs
    if (!name.endsWith(".webmanifest")) {
      assert.ok(text.slice(0, 200).includes("SPDX-License-Identifier: GPL-3.0-or-later"), path);
    }
    // A leading slash breaks under /<repository>/.
    assert.doesNotMatch(text, /(?:href|src)="\/|url\(\s*["']?\/|from\s+["']\/|"start_url":\s*"\//, path);
    assert.doesNotMatch(text, /tetris|tetrimino|tetromino|panel de pon|puzzle league|galaga|meteos|puzzle bobble|bust-a-move/i, path);
    assert.doesNotMatch(text, /SharedArrayBuffer/, path);
  }
});
