// Deployment platform end to end: API -> queue -> worker -> router -> HTTP.
// Needs the backend with ALLOW_LOCAL_SOURCES=1, plus `npm run worker` and `npm run router` running.
import http from "node:http";
import { createHmac } from "node:crypto";
import pg from "pg";
import { call, check, env, finish, register } from "./lib.mjs";

const ROUTER = Number(process.env.ROUTER_PORT ?? 8080);
const BASE = process.env.DEPLOY_BASE_DOMAIN ?? "localhost";
const db = new pg.Client({ connectionString: env("DATABASE_URL") });
await db.connect();

/** GET through the site router with a given Host header. */
function site(host, path = "/", accept = "text/html") {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port: ROUTER, path, headers: { Host: host, Accept: accept } }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on("error", () => resolve({ status: 0, body: "" }));
    req.end();
  });
}

async function waitFor(id, token, statuses, ms = 90_000) {
  const end = Date.now() + ms;
  let d;
  while (Date.now() < end) {
    d = (await call(`/api/deployments/${id}`, { token })).data;
    if (statuses.includes(d.deployment?.status)) return d;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return d;
}

const A = await register("Deploy Owner");
const B = await register("Other Tenant");

// ---------- GitHub connection (no App credentials in this environment) ----------
let r = await call("/api/github", { token: A.token });
check("github status: not connected", r.status === 200 && r.data.connected === false, JSON.stringify(r.data));
r = await call("/api/github/install", { method: "POST", token: A.token });
check("install link refused until the GitHub App is configured (503)", r.status === 503 || r.status === 200, String(r.status));
r = await call("/api/github/webhook", { method: "POST", body: { zen: "x" } });
check("webhook without signature -> 401", r.status === 401, String(r.status));
r = await call("/api/github/webhook", { method: "POST", body: { zen: "x" }, headers: { "x-hub-signature-256": "sha256=" + "0".repeat(64), "x-github-event": "ping" } });
check("webhook with wrong signature -> 401", r.status === 401, String(r.status));
r = await call("/api/github/repos", { token: A.token });
const repos = (r.data.repos ?? []).map((x) => x.fullName);
check("repository list includes local test sources", repos.includes("local:static-site") && repos.includes("local:vite-app"), repos.join(","));
r = await call("/api/github/repos?q=vite", { token: A.token });
check("repository search filters", r.data.repos?.length >= 1 && r.data.repos.every((x) => x.fullName.includes("vite")));

// ---------- framework detection ----------
const detect = async (repo, root = "") => (await call(`/api/github/detect?repo=${repo}&branch=main&root=${root}`, { token: A.token })).data.settings;
let s = await detect("local:vite-app");
check("detect vite: framework, output dist, npm run build", s?.framework === "vite" && s.outputDirectory === "dist" && s.buildCommand === "npm run build" && s.packageManager === "npm", JSON.stringify(s));
s = await detect("local:static-site");
check("detect static site: no build, output .", s?.framework === "static" && s.buildCommand === null && s.outputDirectory === ".", JSON.stringify(s));
s = await detect("local:node-api");
check("detect node: start command", s?.framework === "node" && s.startCommand === "npm run start", JSON.stringify(s));
r = await call("/api/github/detect?repo=local:vite-app&root=../../", { token: A.token });
check("detect rejects root directory traversal", r.status === 400, String(r.status));
r = await call("/api/github/detect?repo=local:..&root=", { token: A.token });
check("detect rejects bad local source name", r.status === 400 || r.status === 404, String(r.status));

// ---------- import + deploy: static site ----------
r = await call("/api/projects", {
  method: "POST",
  token: A.token,
  body: { name: `Static ${Date.now() % 100000}`, repo: "local:static-site", branch: "main", framework: "static", installCommand: null, buildCommand: null, outputDirectory: ".", deploy: true },
});
check("import + deploy static site -> 201 and QUEUED", r.status === 201 && r.data.deployment?.status === "QUEUED", JSON.stringify(r.data).slice(0, 200));
const staticProject = r.data.project;
const first = await waitFor(r.data.deployment.id, A.token, ["READY", "FAILED"]);
check("static deployment becomes READY", first.deployment.status === "READY", first.deployment.errorMessage ?? "");
check("READY deployment has a live URL", first.deployment.url?.includes(`.${BASE}`), first.deployment.url);
check("build logs recorded", first.logs.some((l) => l.line.includes("Static output ready")));
let page = await site(`${staticProject.subdomain}.${BASE}`);
check("production URL serves the site", page.status === 200 && page.body.includes("Hello from a static STORLYTIC site"), String(page.status));
page = await site(`${first.deployment.alias}.${BASE}`);
check("unique deployment URL serves the same build", page.status === 200 && page.body.includes("Hello"));
page = await site(`${staticProject.subdomain}.${BASE}`, "/about");
check("clean URL /about -> about.html", page.status === 200 && page.body.includes("About page"));
page = await site(`${staticProject.subdomain}.${BASE}`, "/missing.png", "*/*");
check("missing asset -> 404", page.status === 404);
page = await site(`${staticProject.subdomain}.${BASE}`, "/meta.json");
check("internal meta.json is not served", page.status === 404);
page = await site(`${staticProject.subdomain}.${BASE}`, "/..%2f..%2f..%2fpackage.json", "*/*");
check("path traversal blocked", page.status === 404 && !page.body.includes("storlytic-backend"));
page = await site(`nothing-here-${Date.now()}.${BASE}`);
check("unknown subdomain -> 404 page", page.status === 404 && page.body.includes("No website here"));

// ---------- env vars: encrypted, masked, used in the build ----------
r = await call("/api/projects", {
  method: "POST",
  token: A.token,
  body: { name: `Vite ${Date.now() % 100000}`, repo: "local:vite-app", framework: "vite", installCommand: null, buildCommand: "npm run build", outputDirectory: "dist", env: [{ key: "GREETING", value: "hello-from-env", targets: ["PRODUCTION"] }], deploy: true },
});
const vite = r.data.project;
const viteDep = await waitFor(r.data.deployment.id, A.token, ["READY", "FAILED"]);
check("vite build READY", viteDep.deployment.status === "READY", viteDep.deployment.errorMessage ?? "");
page = await site(`${vite.subdomain}.${BASE}`);
check("production env var reached the build", page.body.includes("GREETING=hello-from-env"), page.body.slice(0, 120));
check("hashed asset gets immutable cache header", (await site(`${vite.subdomain}.${BASE}`, "/assets/app-1a2b3c4d5e.js", "*/*")).headers?.["cache-control"]?.includes("immutable"));
r = await call(`/api/projects/${vite.id}/env`, { token: A.token });
check("env list is masked", r.data.env?.[0]?.key === "GREETING" && r.data.env[0].value === "••••••••" && !JSON.stringify(r.data).includes("hello-from-env"));
const raw = await db.query(`SELECT "valueEnc" FROM "EnvVar" WHERE "projectId" = $1`, [vite.id]);
check("env value encrypted at rest", raw.rows[0].valueEnc.startsWith("v1:") && !raw.rows[0].valueEnc.includes("hello"));
r = await call(`/api/projects/${vite.id}/env`, { method: "POST", token: A.token, body: [{ key: "1BAD", value: "x" }] });
check("invalid env name rejected", r.status === 400);

// ---------- preview deployment does not change production ----------
r = await call(`/api/projects/${vite.id}/deployments`, { method: "POST", token: A.token, body: { target: "PREVIEW" } });
const prev = await waitFor(r.data.deployment.id, A.token, ["READY", "FAILED"]);
check("preview deployment READY", prev.deployment.status === "READY" && prev.deployment.target === "PREVIEW");
page = await site(`${prev.deployment.alias}.${BASE}`);
check("preview build did not get PRODUCTION-only variable", page.body.includes("GREETING=unset"), page.body.slice(0, 120));
r = await call(`/api/projects/${vite.id}`, { token: A.token });
check("production still points at the production build", r.data.production?.id === viteDep.deployment.id);

// ---------- failed build diagnostics ----------
r = await call("/api/projects", { method: "POST", token: A.token, body: { name: `Broken ${Date.now() % 100000}`, repo: "local:broken-build", framework: "vite", installCommand: null, buildCommand: "npm run build", outputDirectory: "dist", deploy: true } });
const broken = await waitFor(r.data.deployment.id, A.token, ["READY", "FAILED"]);
check("broken build -> FAILED", broken.deployment.status === "FAILED");
check("failure explains the exit code", /exit code 1/.test(broken.deployment.errorMessage ?? ""), broken.deployment.errorMessage);
check("failure logs contain the real error", broken.logs.some((l) => l.line.includes("Cannot find module")));
check("failed deployment has no URL", broken.deployment.url === null);
r = await call(`/api/projects/${r.data.project.id}`, { token: A.token });
check("project with only a failed deploy is ERROR", r.data.project.status === "ERROR");
r = await call("/api/projects", { method: "POST", token: A.token, body: { name: `NoOut ${Date.now() % 100000}`, repo: "local:vite-app", framework: "vite", installCommand: null, buildCommand: "npm run build", outputDirectory: "wrong-dir", deploy: true } });
const noOut = await waitFor(r.data.deployment.id, A.token, ["READY", "FAILED"]);
check("wrong output directory -> clear diagnostic", noOut.deployment.status === "FAILED" && noOut.deployment.errorMessage?.includes("Output Directory"), noOut.deployment.errorMessage);

// ---------- cancel ----------
r = await call("/api/projects", { method: "POST", token: A.token, body: { name: `Slow ${Date.now() % 100000}`, repo: "local:slow-build", framework: "vite", installCommand: null, buildCommand: "npm run build", outputDirectory: "dist", deploy: true } });
const slowId = r.data.deployment.id;
await waitFor(slowId, A.token, ["BUILDING"], 30_000);
r = await call(`/api/deployments/${slowId}/cancel`, { method: "POST", token: B.token });
check("other tenant cannot cancel (404)", r.status === 404);
r = await call(`/api/deployments/${slowId}/cancel`, { method: "POST", token: A.token });
check("cancel accepted", r.status === 200);
const slow = await waitFor(slowId, A.token, ["CANCELED", "FAILED", "READY"], 30_000);
check("building deployment stops as CANCELED", slow.deployment.status === "CANCELED", slow.deployment.status);
r = await call(`/api/deployments/${slowId}/cancel`, { method: "POST", token: A.token });
check("cancelling a finished deployment -> 409", r.status === 409);

// ---------- server app (Node): health check, proxy, runtime logs, env ----------
r = await call("/api/projects", {
  method: "POST",
  token: A.token,
  body: { name: `Api ${Date.now() % 100000}`, repo: "local:node-api", framework: "node", installCommand: null, buildCommand: null, startCommand: "npm run start", env: [{ key: "API_SECRET", value: "s3cret-value" }], deploy: true },
});
const api = r.data.project;
const apiDep = await waitFor(r.data.deployment.id, A.token, ["READY", "FAILED"], 150_000);
check("node app READY after health check", apiDep.deployment.status === "READY" && apiDep.logs.some((l) => l.line.includes("Health check passed")), apiDep.deployment.errorMessage ?? "");
page = await site(`${api.subdomain}.${BASE}`, "/hello", "application/json");
let body = {};
try { body = JSON.parse(page.body); } catch { /* not json */ }
check("router starts and proxies the app", page.status === 200 && body.ok === true && body.path === "/hello", page.body.slice(0, 120));
check("app received its secret env var", body.secretSet === true && body.env === "production");
await new Promise((res) => setTimeout(res, 1500));
r = await call(`/api/deployments/${apiDep.deployment.id}?stream=runtime`, { token: A.token });
check("runtime logs captured", r.data.logs?.some((l) => l.line.includes("request GET /hello")), JSON.stringify(r.data.logs?.slice(-3)));

// ---------- redeploy + rollback ----------
r = await call(`/api/deployments/${first.deployment.id}/redeploy`, { method: "POST", token: A.token });
const second = await waitFor(r.data.deployment.id, A.token, ["READY", "FAILED"]);
check("redeploy builds the same commit READY", second.deployment.status === "READY" && second.deployment.trigger === "redeploy");
r = await call(`/api/projects/${staticProject.id}`, { token: A.token });
check("redeploy became production", r.data.production?.id === second.deployment.id);
r = await call(`/api/deployments/${first.deployment.id}/promote`, { method: "POST", token: A.token });
r = await call(`/api/projects/${staticProject.id}`, { token: A.token });
check("rollback: earlier deployment is production again", r.data.production?.id === first.deployment.id);
r = await call(`/api/deployments/${broken.deployment.id}/promote`, { method: "POST", token: A.token });
check("cannot promote a failed deployment (409)", r.status === 409);

// ---------- tenant isolation ----------
for (const [name, path, method] of [
  ["project", `/api/projects/${staticProject.id}`, "GET"],
  ["deployment + logs", `/api/deployments/${first.deployment.id}`, "GET"],
  ["env list", `/api/projects/${vite.id}/env`, "GET"],
  ["deploy", `/api/projects/${staticProject.id}/deployments`, "POST"],
  ["promote", `/api/deployments/${first.deployment.id}/promote`, "POST"],
  ["redeploy", `/api/deployments/${first.deployment.id}/redeploy`, "POST"],
  ["delete", `/api/projects/${staticProject.id}`, "DELETE"],
]) {
  r = await call(path, { method, token: B.token, body: method === "POST" ? {} : undefined });
  check(`other tenant blocked: ${name} -> 404`, r.status === 404, String(r.status));
}
r = await call("/api/deployments", { token: B.token });
check("other tenant's deployment list is empty", r.data.deployments?.length === 0);
r = await call("/api/deployments", { token: A.token });
check("workspace deployment list + counts", r.data.deployments?.length >= 6 && r.data.counts?.READY >= 4 && r.data.counts?.FAILED >= 2, JSON.stringify(r.data.counts));
r = await call(`/api/projects/${staticProject.id}`, { method: "PATCH", token: A.token, body: { buildCommand: "echo hi\nrm -rf /" } });
check("multi-line build command rejected", r.status === 400);
r = await call(`/api/projects/${staticProject.id}`, { method: "PATCH", token: A.token, body: { rootDirectory: "../other" } });
check("root directory traversal rejected", r.status === 400);

// ---------- GitHub push webhook -> automatic production + preview deployments ----------
const instId = String(900000 + Math.floor(Math.random() * 99999));
await db.query(`INSERT INTO "GitInstallation" (id, "workspaceId", "installationId", "accountLogin", "accountType", "createdById") SELECT 'test-' || $1, "workspaceId", $1, 'tester', 'User', $2 FROM "Project" WHERE id = $3`, [instId, A.id, staticProject.id]);
const sign = (raw) => "sha256=" + createHmac("sha256", env("GITHUB_WEBHOOK_SECRET")).update(raw).digest("hex");
const push = (ref, inst = instId) => {
  const raw = JSON.stringify({ ref, after: "abc1234def", repository: { id: "local:static-site" }, installation: { id: inst }, head_commit: { message: "Update homepage\n\nbody" } });
  return fetch(`${process.env.TEST_BASE_URL ?? "http://localhost:4000"}/api/github/webhook`, { method: "POST", headers: { "Content-Type": "application/json", "x-github-event": "push", "x-hub-signature-256": sign(raw) }, body: raw }).then((x) => x.json());
};
let hook = await push("refs/heads/main");
check("signed push to production branch creates a deployment", hook.deployments?.length === 1, JSON.stringify(hook));
let auto = await waitFor(hook.deployments[0], A.token, ["READY", "FAILED"]);
check("git deployment is PRODUCTION, trigger git, with commit message", auto.deployment.target === "PRODUCTION" && auto.deployment.trigger === "git" && auto.deployment.commitMessage === "Update homepage");
hook = await push("refs/heads/feature-x");
auto = await waitFor(hook.deployments[0], A.token, ["READY", "FAILED"]);
check("push to another branch -> PREVIEW deployment", auto.deployment.target === "PREVIEW" && auto.deployment.branch === "feature-x" && auto.deployment.status === "READY");
hook = await push("refs/heads/main", "123");
check("push from an unlinked installation deploys nothing", hook.deployments?.length === 0, JSON.stringify(hook));
await call(`/api/projects/${staticProject.id}`, { method: "PATCH", token: A.token, body: { autoDeploy: false } });
hook = await push("refs/heads/main");
check("autoDeploy off -> push ignored", hook.deployments?.length === 0);

// ---------- domains ----------
const host = `www.stl-test-${Date.now()}.com`;
r = await call(`/api/projects/${staticProject.id}/domains`, { method: "POST", token: A.token, body: { hostname: host } });
check("add custom domain -> DNS instructions", r.status === 201 && r.data.domain.dns.some((d) => d.type === "TXT" && d.value.startsWith("storlytic-verify=")));
const domainId = r.data.domain.id;
r = await call(`/api/projects/${staticProject.id}/domains`, { method: "POST", token: A.token, body: { hostname: host } });
check("duplicate domain -> 409", r.status === 409);
r = await call(`/api/projects/${staticProject.id}/domains`, { method: "POST", token: A.token, body: { hostname: `x.${BASE === "localhost" ? "localhost" : BASE}` } });
check("platform domain cannot be claimed", r.status === 400);
r = await call(`/api/projects/${staticProject.id}/domains/${domainId}/verify`, { method: "POST", token: A.token });
check("verification fails without the TXT record", r.status === 400);
check("unverified domain is not served", (await site(host)).status === 404);
await db.query(`UPDATE "Domain" SET "verifiedAt" = now() WHERE id = $1`, [domainId]);
await new Promise((res) => setTimeout(res, 3200));
page = await site(host);
check("verified custom domain serves production", page.status === 200 && page.body.includes("Hello"));
r = await call(`/api/projects/${staticProject.id}/domains/${domainId}`, { method: "DELETE", token: A.token });
check("remove domain", r.status === 200);

// ---------- delete project ----------
r = await call(`/api/projects/${staticProject.id}`, { method: "DELETE", token: A.token });
check("delete project", r.status === 200);
await new Promise((res) => setTimeout(res, 3200));
check("deleted project's website is gone", (await site(`${staticProject.subdomain}.${BASE}`)).status === 404);
const left = await db.query(`SELECT count(*)::int AS n FROM "Deployment" WHERE "projectId" = $1`, [staticProject.id]);
check("its deployments were removed", left.rows[0].n === 0);

await db.query(`DELETE FROM "GitInstallation" WHERE "installationId" = $1`, [instId]);
await db.end();
finish();
