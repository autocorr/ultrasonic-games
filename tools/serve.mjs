// SPDX-License-Identifier: GPL-3.0-or-later
// Static server for site/ on localhost:  node tools/serve.mjs [--port N]

import { createServer } from "node:http";
import { readFile, realpath, stat } from "node:fs/promises";
import { extname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_ROOT = fileURLToPath(new URL("../site/", import.meta.url));
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".wav": "audio/wav",
  ".txt": "text/plain; charset=utf-8",
};

function reply(res, status, headers = {}, body) {
  res.writeHead(status, { "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff", ...headers });
  res.end(body);
}

async function handle(root, req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") return reply(res, 405, { Allow: "GET, HEAD" });
  const [raw] = req.url.split("?");
  let path;
  try {
    path = decodeURIComponent(raw);
  } catch {
    return reply(res, 400);
  }
  const parts = path.split(/[/\\]/);
  // Refuses "..", and with it every other dot file.
  if (!path.startsWith("/") || path.includes("\0") || parts.some((p) => p.startsWith("."))) {
    return reply(res, 404);
  }
  try {
    let file = join(root, ...parts);
    if ((await stat(file)).isDirectory()) {
      if (!path.endsWith("/")) {
        // Collapse leading slashes so the redirect cannot name another host.
        return reply(res, 301, { Location: `${raw.replace(/^\/+/, "/")}/` });
      }
      file = join(file, "index.html");
    }
    const real = await realpath(file); // a symlink must not lead outside the root
    if (!real.startsWith(root + sep)) return reply(res, 404);
    const data = await readFile(real);
    const headers = {
      "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
      "Content-Length": data.length,
    };
    reply(res, 200, headers, req.method === "HEAD" ? undefined : data);
  } catch {
    reply(res, 404, { "Content-Type": "text/plain; charset=utf-8" }, "Not found\n");
  }
}

/**
 * Serve a directory on 127.0.0.1.
 * @param {{port?: number, root?: string}} [options] port 0 picks a free port
 * @returns {Promise<{port: number, close: () => Promise<void>}>}
 */
export async function startServer({ port = 8080, root = DEFAULT_ROOT } = {}) {
  const realRoot = await realpath(root);
  const server = createServer((req, res) => handle(realRoot, req, res));
  await new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", ok);
  });
  return {
    port: server.address().port,
    close: () =>
      new Promise((ok) => {
        server.close(() => ok());
        server.closeAllConnections();
      }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const at = process.argv.indexOf("--port");
  const port = at >= 0 ? Number(process.argv[at + 1]) : 8080;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error("usage: node tools/serve.mjs [--port N]");
    process.exit(2);
  }
  const server = await startServer({ port });
  console.log(`http://localhost:${server.port}/`);
}
