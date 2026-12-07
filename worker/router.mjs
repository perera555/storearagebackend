// STORLYTIC site router: serves every deployed website by Host header.
//   <subdomain>.<DEPLOY_BASE_DOMAIN>   -> the project's current production deployment
//   <alias>.<DEPLOY_BASE_DOMAIN>       -> one specific READY deployment (unique / preview URL)
//   verified custom domain             -> the project's production deployment
// Static output is served from disk; server apps (Next.js / Node) are started on first request in an
// isolated container and stopped again after RUNTIME_IDLE_MIN minutes without traffic.
// TLS terminates in front of this (Caddy on-demand TLS asks GET /__storlytic/tls-check?domain=...).
import http from "node:http";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { BASE_DOMAIN, LogWriter, SITES_DIR, projectEnv, q } from "./lib.mjs";
import { serve, waitForHttp } from "./runner.mjs";

const PORT = Number(process.env.ROUTER_PORT ?? 8080);
const IDLE_MS = Number(process.env.RUNTIME_IDLE_MIN ?? 15) * 60_000;
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".avif": "image/avif", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8", ".xml": "application/xml", ".woff": "font/woff",
  ".woff2": "font/woff2", ".map": "application/json", ".webmanifest": "application/manifest+json", ".wasm": "application/wasm", ".pdf": "application/pdf",
};

const cache = new Map();
async function resolve(host) {
  const hit = cache.get(host);
  if (hit && hit.exp > Date.now()) return hit.value;
  const base = BASE_DOMAIN();
  let rows = [];
  if (host.endsWith(`.${base}`)) {
    const label = host.slice(0, -base.length - 1);
    if (/^[a-z0-9-]+$/.test(label)) {
      rows = await q(
        `SELECT d.id, d."projectId", d.target FROM "Project" p JOIN "Deployment" d ON d.id = p."productionDeploymentId" WHERE p.subdomain = $1 AND d.status = 'READY'`,
        [label],
      );
      if (!rows.length) rows = await q(`SELECT id, "projectId", target FROM "Deployment" WHERE alias = $1 AND status = 'READY'`, [label]);
    }
  } else {
    rows = await q(
      `SELECT d.id, d."projectId", d.target FROM "Domain" dm JOIN "Project" p ON p.id = dm."projectId"
       JOIN "Deployment" d ON d.id = p."productionDeploymentId" WHERE dm.hostname = $1 AND dm."verifiedAt" IS NOT NULL AND d.status = 'READY'`,
      [host],
    );
  }
  const value = rows[0] ?? null;
  cache.set(host, { value, exp: Date.now() + 3000 });
  return value;
}

function page(res, status, title, text) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(`<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px system-ui;background:#0b1020;color:#cbd5e1;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><h1 style="color:#fff">${title}</h1><p>${text}</p><p style="color:#64748b;font-size:13px">STORLYTIC Cloud</p></div>`);
}

function serveStatic(req, res, root) {
  let rel;
  try {
    rel = decodeURIComponent(new URL(req.url, "http://x").pathname);
  } catch {
    return page(res, 400, "Bad request", "The address is not valid.");
  }
  const safe = (p) => {
    const full = path.resolve(root, "." + path.posix.normalize("/" + p));
    return full === root || full.startsWith(root + path.sep) ? full : null;
  };
  const isFile = (p) => p && existsSync(p) && statSync(p).isFile();
  let file = safe(rel);
  if (file && existsSync(file) && statSync(file).isDirectory()) file = path.join(file, "index.html");
  if (!isFile(file) && isFile(safe(rel + ".html"))) file = safe(rel + ".html");
  let status = 200;
  if (!isFile(file)) {
    const wantsHtml = !path.extname(rel) && (req.headers.accept ?? "").includes("text/html");
    if (wantsHtml && isFile(path.join(root, "index.html"))) file = path.join(root, "index.html"); // single-page app fallback
    else if (isFile(path.join(root, "404.html"))) (file = path.join(root, "404.html")), (status = 404);
    else return page(res, 404, "Page not found", "This page does not exist on this website.");
  }
  if (path.basename(file) === "meta.json" && path.dirname(file) === root) return page(res, 404, "Page not found", "This page does not exist on this website.");
  const ext = path.extname(file).toLowerCase();
  const immutable = /[.-][0-9a-f]{8,}\./i.test(path.basename(file)) || rel.startsWith("/assets/");
  res.writeHead(status, {
    "Content-Type": TYPES[ext] ?? "application/octet-stream",
    "Content-Length": statSync(file).size,
    "Cache-Control": ext === ".html" ? "no-cache" : immutable ? "public, max-age=31536000, immutable" : "public, max-age=3600",
    "X-Content-Type-Options": "nosniff",
  });
  if (req.method === "HEAD") return res.end();
  createReadStream(file).pipe(res);
}

// ---------- server runtimes ----------
const runtimes = new Map();
let nextPort = Number(process.env.RUNTIME_PORT_START ?? 20000);

async function runtimeFor(target, dir) {
  const existing = runtimes.get(target.id);
  if (existing) return existing.ready.then((ok) => (ok ? existing : null));
  const meta = JSON.parse(readFileSync(path.join(dir, "meta.json"), "utf8"));
  const port = nextPort++;
  const log = new LogWriter(target.id, "runtime", 5000);
  const env = { ...(await projectEnv(target.projectId, target.target)), STORLYTIC: "1", STORLYTIC_ENV: target.target.toLowerCase() };
  const app = serve({ name: `stl-run-${target.id}`, cmd: meta.startCommand, hostDir: path.join(dir, "app"), workdir: meta.workdir, env, nodeVersion: meta.nodeVersion, port, onOut: (s, d) => log.chunk(s, d) });
  const rt = { port, app, log, lastUsed: Date.now(), alive: true };
  app.child.on("close", (code) => {
    rt.alive = false;
    runtimes.delete(target.id);
    log.system(`App stopped (exit code ${code ?? "?"})`);
    log.close();
  });
  log.system(`Starting app: ${meta.startCommand}`);
  rt.ready = waitForHttp(port, 60_000, () => rt.alive);
  runtimes.set(target.id, rt);
  const ok = await rt.ready;
  if (!ok) app.stop();
  return ok ? rt : null;
}

setInterval(() => {
  for (const [id, rt] of runtimes) if (Date.now() - rt.lastUsed > IDLE_MS) (rt.log.system("Stopping idle app"), rt.app.stop(), runtimes.delete(id));
}, 60_000).unref();

function proxy(req, res, rt, host) {
  const up = http.request(
    { host: "127.0.0.1", port: rt.port, method: req.method, path: req.url, headers: { ...req.headers, "x-forwarded-host": host, "x-forwarded-proto": req.headers["x-forwarded-proto"] ?? "https" } },
    (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    },
  );
  up.on("error", () => page(res, 502, "App not responding", "The website's server did not answer. Check its runtime logs."));
  req.pipe(up);
}

http
  .createServer(async (req, res) => {
    try {
      const host = (req.headers.host ?? "").split(":")[0].toLowerCase();
      if (req.url.startsWith("/__storlytic/tls-check")) {
        // Only for the local TLS proxy: is this a hostname we serve (so a certificate may be issued)?
        const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
        const domain = new URL(req.url, "http://x").searchParams.get("domain")?.toLowerCase() ?? "";
        const ok = local && (await resolve(domain));
        res.writeHead(ok ? 200 : 404).end();
        return;
      }
      const target = await resolve(host);
      if (!target) return page(res, 404, "No website here", "There is no deployment at this address yet.");
      const dir = path.join(SITES_DIR(), target.id);
      if (!existsSync(path.join(dir, "meta.json"))) return page(res, 404, "Deployment files missing", "This deployment is not available on this server.");
      const kind = JSON.parse(readFileSync(path.join(dir, "meta.json"), "utf8")).kind;
      if (kind === "static") return serveStatic(req, res, path.resolve(dir));
      const rt = await runtimeFor(target, dir);
      if (!rt) return page(res, 502, "App failed to start", "The website's server could not start. Check its runtime logs.");
      rt.lastUsed = Date.now();
      proxy(req, res, rt, host);
    } catch (e) {
      console.error("[router]", e);
      if (!res.headersSent) page(res, 500, "Something went wrong", "Please try again.");
    }
  })
  .listen(PORT, () => console.log(`[router] serving *.${BASE_DOMAIN()} on port ${PORT}`));
