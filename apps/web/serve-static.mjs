#!/usr/bin/env node
/** Minimal static file server for Astro `dist/` (prod Docker). No Host allowlist. */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "dist");
const host = process.env.HOST ?? "0.0.0.0";
const port = Number(process.env.PORT ?? 4321);

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

function safeJoin(base, reqPath) {
  const decoded = decodeURIComponent(reqPath.split("?")[0] || "/");
  const cleaned = path.normalize(decoded).replace(/^(\.\.[/\\])+/, "");
  const full = path.join(base, cleaned);
  if (!full.startsWith(base)) return null;
  return full;
}

function send(res, code, body, type) {
  res.writeHead(code, {
    "Content-Type": type ?? "text/plain; charset=utf-8",
    "Cache-Control": code === 200 ? "public, max-age=60" : "no-store",
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  let target = safeJoin(root, req.url ?? "/");
  if (!target) return send(res, 403, "Forbidden");

  fs.stat(target, (err, st) => {
    if (!err && st.isDirectory()) target = path.join(target, "index.html");
    fs.readFile(target, (e, data) => {
      if (!e) {
        return send(res, 200, data, TYPES[path.extname(target)] ?? "application/octet-stream");
      }
      // SPA-ish fallback for client routes
      fs.readFile(path.join(root, "index.html"), (e2, html) => {
        if (e2) return send(res, 404, "Not found");
        send(res, 200, html, TYPES[".html"]);
      });
    });
  });
});

server.listen(port, host, () => {
  console.log(`[web] static ${root} on http://${host}:${port}`);
});
