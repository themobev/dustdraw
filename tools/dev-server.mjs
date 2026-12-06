// Local stand-in for the Netlify site: serves public/ and answers /api/duel with the
// real function logic over an in-memory store. Usage: node tools/dev-server.mjs [port]
import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { handle } from "../netlify/functions/duel.mjs";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "public");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml" };
const memStore = () => {
  const m = new Map();
  return {
    async get(k) { return m.has(k) ? JSON.parse(m.get(k)) : null; },
    async setJSON(k, v) { m.set(k, JSON.stringify(v)); },
    async delete(k) { m.delete(k); },
  };
};
const stores = { "/api/duel": memStore() };

export function start(port = 8788) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://x");
      if (stores[url.pathname]) {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const r = await handle(new Request("http://x" + url.pathname, { method: req.method, body: req.method === "POST" ? Buffer.concat(chunks) : undefined, headers: { "content-type": "application/json" } }), stores[url.pathname]);
        res.writeHead(r.status, Object.fromEntries(r.headers));
        res.end(await r.text());
        return;
      }
      let p = normalize(decodeURIComponent(url.pathname));
      if (p.endsWith("/") || p.endsWith("\\")) p += "index.html";
      const file = join(ROOT, p);
      if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
      let body;
      try { body = await readFile(file); }
      catch { if (!extname(p)) { res.writeHead(302, { location: url.pathname + "/" }); res.end(); return; } res.writeHead(404); res.end("not found"); return; }
      res.writeHead(200, { "content-type": TYPES[extname(file)] || "application/octet-stream", "cache-control": "no-store" });
      res.end(body);
    } catch (e) { res.writeHead(500); res.end(String(e)); }
  });
  return new Promise((ok) => server.listen(port, () => ok(server)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = +process.argv[2] || 8788;
  start(port).then(() => console.log("Dustdraw dev server: http://localhost:" + port + "/"));
}
