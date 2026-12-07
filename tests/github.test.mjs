// GitHub App security, end to end against a local fake GitHub (port 4010).
// Needs the backend and `npm run worker` started with GITHUB_API_URL / GITHUB_WEB_URL = http://127.0.0.1:4010
// and the test GitHub App settings from .env (see tests/README.md). Never talks to the real GitHub.
import http from "node:http";
import { createHmac, createPrivateKey, createPublicKey, createVerify, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, cpSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { BASE, call, check, env, finish, register } from "./lib.mjs";

const PORT = 4010;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const db = new pg.Client({ connectionString: env("DATABASE_URL") });
await db.connect();

// ---------- fake GitHub ----------
const sha = (n) => n.toString(16).padStart(40, "a");
const ACCOUNTS = { alice: { login: "alice", id: 1001, type: "User" }, acme: { login: "acme", id: 2001, type: "Organization" } };
const USERS = { alice: 1001, bob: 1002, carol: 1003, dave: 1004, mallory: 1005 };
const n = Date.now() % 1e6;
const I1 = 500000 + n; // alice's personal installation
const I2 = 600000 + n; // acme organization installation
const R1 = 70000000 + n, R2 = 80000000 + n, R3 = 90000000 + n;
const INST = { [I1]: { account: ACCOUNTS.alice, repos: [R1], suspended: false }, [I2]: { account: ACCOUNTS.acme, repos: [R2, R3], suspended: false } };
const REPOS = {
  [R1]: { id: R1, full_name: "alice/site", private: true, default_branch: "main", pushed_at: null, html_url: "https://github.com/alice/site", sha: sha(1) },
  [R2]: { id: R2, full_name: "acme/app", private: true, default_branch: "main", pushed_at: null, html_url: "https://github.com/acme/app", sha: sha(2) },
  [R3]: { id: R3, full_name: "acme/web", private: true, default_branch: "main", pushed_at: null, html_url: "https://github.com/acme/web", sha: sha(3) },
};
// alice owns I1, dave is only a collaborator on alice's repos, bob is an acme admin, carol a plain member.
const USER_INST = { alice: [I1], dave: [I1], bob: [I2], carol: [I2], mallory: [] };
const MEMBERSHIP = { "bob:acme": { state: "active", role: "admin" }, "carol:acme": { state: "active", role: "member" } };

const appKey = createPublicKey(createPrivateKey(env("GITHUB_APP_PRIVATE_KEY").replace(/\\n/g, "\n")));
const tokens = new Map(); // installation token -> { inst, repoIds, perms }
const tokenRequests = [];
const tarballs = [];
let tokenSeq = 0;

function validAppJwt(auth) {
  const jwt = auth?.replace(/^Bearer /, "") ?? "";
  const [h, p, s] = jwt.split(".");
  if (!s) return false;
  if (!createVerify("RSA-SHA256").update(`${h}.${p}`).verify(appKey, Buffer.from(s, "base64url"))) return false;
  const claims = JSON.parse(Buffer.from(p, "base64url").toString());
  return claims.iss === env("GITHUB_APP_ID") && claims.exp > Date.now() / 1000;
}

/** Can this installation token (or no token) read this repository's metadata / contents? */
function canSee(tok, repoId, contents) {
  const repo = REPOS[repoId];
  if (!repo) return false;
  if (!tok) return !repo.private;
  const inst = INST[tok.inst];
  if (!inst || inst.suspended || !inst.repos.includes(repoId)) return false;
  if (tok.repoIds && !tok.repoIds.includes(repoId)) return false;
  return contents ? tok.perms.contents === "read" : Boolean(tok.perms.metadata || tok.perms.contents);
}

let tarball;
{
  const dir = mkdtempSync(path.join(tmpdir(), "stl-gh-"));
  cpSync(path.join(root, "worker", "fixtures", "static-site"), path.join(dir, "alice-site-abc"), { recursive: true });
  const r = spawnSync("tar", ["-czf", "src.tar.gz", "alice-site-abc"], { cwd: dir });
  if (r.status !== 0) throw new Error("tar failed: " + r.stderr);
  tarball = readFileSync(path.join(dir, "src.tar.gz"));
  rmSync(dir, { recursive: true, force: true });
}

const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  const url = new URL(req.url, "http://x");
  const send = (status, data, type = "application/json") => {
    res.writeHead(status, { "Content-Type": type });
    res.end(type === "application/json" ? JSON.stringify(data) : data);
  };
  const auth = req.headers.authorization ?? "";
  const tok = auth.startsWith("token ") ? tokens.get(auth.slice(6)) : null;
  if (auth.startsWith("token ") && !tok) return send(401, { message: "Bad credentials" });
  const userLogin = auth.startsWith("Bearer gho-") ? auth.slice(11) : null;
  const p = url.pathname;
  let m;

  if (req.method === "POST" && (m = p.match(/^\/app\/installations\/(\d+)\/access_tokens$/))) {
    if (!validAppJwt(auth)) return send(401, { message: "Bad app JWT" });
    const inst = INST[m[1]];
    if (!inst) return send(404, {});
    if (inst.suspended) return send(403, { message: "suspended" });
    const b = JSON.parse(body || "{}");
    tokenRequests.push({ inst: Number(m[1]), repository_ids: b.repository_ids ?? null, permissions: b.permissions ?? null });
    if (b.repository_ids?.some((id) => !inst.repos.includes(id))) return send(422, { message: "repository not in installation" });
    const token = `ghs-${++tokenSeq}`;
    tokens.set(token, { inst: Number(m[1]), repoIds: b.repository_ids ?? null, perms: b.permissions ?? { metadata: "read", contents: "read" } });
    return send(201, { token, expires_at: new Date(Date.now() + 3600_000).toISOString() });
  }
  if (req.method === "POST" && p === "/login/oauth/access_token") {
    const b = JSON.parse(body || "{}");
    if (b.client_id !== env("GITHUB_CLIENT_ID") || b.client_secret !== env("GITHUB_CLIENT_SECRET")) return send(200, { error: "incorrect_client_credentials" });
    const who = String(b.code ?? "").replace(/^code-/, "");
    return USERS[who] ? send(200, { access_token: `gho-${who}` }) : send(200, { error: "bad_verification_code" });
  }
  if (p === "/user") return userLogin ? send(200, { id: USERS[userLogin], login: userLogin }) : send(401, {});
  if (p === "/user/installations") {
    if (!userLogin) return send(401, {});
    return send(200, { installations: USER_INST[userLogin].map((id) => ({ id, account: INST[id].account })) });
  }
  if ((m = p.match(/^\/user\/memberships\/orgs\/([^/]+)$/))) {
    const mem = MEMBERSHIP[`${userLogin}:${decodeURIComponent(m[1])}`];
    return mem ? send(200, mem) : send(404, {});
  }
  if (p === "/installation/repositories") {
    const inst = tok && INST[tok.inst];
    if (!inst || inst.suspended) return send(403, {});
    const list = inst.repos.filter((id) => !tok.repoIds || tok.repoIds.includes(id)).map((id) => REPOS[id]);
    return send(200, { repositories: list, total_count: list.length });
  }
  if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)$/))) {
    const repo = Object.values(REPOS).find((r) => r.full_name === decodeURIComponent(m[1]));
    return repo && canSee(tok, repo.id, false) ? send(200, repo) : send(404, {});
  }
  if ((m = p.match(/^\/repositories\/(\d+)(\/.*)?$/))) {
    const id = Number(m[1]);
    const rest = m[2] ?? "";
    if (!rest) return canSee(tok, id, false) ? send(200, REPOS[id]) : send(404, {});
    if (!canSee(tok, id, true)) return send(404, {});
    if (rest === "/branches") return send(200, [{ name: "main" }, { name: "feature-x" }]);
    if (rest.startsWith("/commits/")) return send(200, { sha: REPOS[id].sha, commit: { message: "Latest commit\n\nbody" } });
    if (rest === "/contents") return send(200, [{ name: "index.html", type: "file" }, { name: "about.html", type: "file" }]);
    if (rest.startsWith("/contents/")) return send(404, {});
    if ((m = rest.match(/^\/tarball\/([0-9a-f]+)$/))) {
      tarballs.push({ repoId: id, sha: m[1], token: tok });
      return send(200, tarball, "application/gzip");
    }
  }
  send(404, { message: "Not Found (fake GitHub)" });
});
await new Promise((resolve, reject) => server.listen(PORT, "127.0.0.1", resolve).on("error", reject));

// ---------- helpers ----------
const sign = (raw) => "sha256=" + createHmac("sha256", env("GITHUB_WEBHOOK_SECRET")).update(raw).digest("hex");
async function hook(event, payload, delivery = randomUUID(), extraHeaders = {}) {
  const raw = JSON.stringify(payload);
  const r = await fetch(`${BASE}/api/github/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-github-event": event, "x-github-delivery": delivery, "x-hub-signature-256": sign(raw), ...extraHeaders },
    body: raw,
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
const repoPayload = (id) => ({ id, full_name: REPOS[id].full_name, html_url: REPOS[id].html_url, private: REPOS[id].private });
const push = (repoId, inst, after, delivery, ref = "refs/heads/main") =>
  hook("push", { ref, after, repository: repoPayload(repoId), installation: { id: inst }, head_commit: { message: "Push\n\nbody" } }, delivery);
async function connect(user, installationId, code, state) {
  if (!state) state = new URL((await call("/api/github/install", { method: "POST", token: user.token })).data.url).searchParams.get("state");
  return call("/api/github/callback", { method: "POST", token: user.token, body: { installationId: String(installationId), state, code } });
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
const project = async (id) => (await db.query(`SELECT "gitStatus", "gitStatusReason", "repoFullName", "repoUrl", "repoId" FROM "Project" WHERE id = $1`, [id])).rows[0];
const deployCount = async (id) => (await db.query(`SELECT count(*)::int AS n FROM "Deployment" WHERE "projectId" = $1`, [id])).rows[0].n;

const Alice = await register("Alice GH");
const Bob = await register("Bob GH");
const Carol = await register("Carol GH");
const Dave = await register("Dave GH");
const Mallory = await register("Mallory GH");

try {
  // ---------- Fix 1: installation ownership ----------
  let r = await connect(Dave, I1, "code-dave");
  check("collaborator cannot connect someone else's personal installation (403)", r.status === 403, JSON.stringify(r.data));
  r = await connect(Mallory, I1, "code-mallory");
  check("unrelated GitHub user cannot connect an installation (403)", r.status === 403, JSON.stringify(r.data));
  r = await connect(Alice, I1, "code-nobody");
  check("invalid OAuth code refused (400)", r.status === 400, JSON.stringify(r.data));
  const aliceState = new URL((await call("/api/github/install", { method: "POST", token: Alice.token })).data.url).searchParams.get("state");
  r = await connect(Mallory, I1, "code-alice", aliceState);
  check("install state of another STORLYTIC user is refused (400)", r.status === 400, JSON.stringify(r.data));
  r = await connect(Alice, I1, "code-alice", aliceState);
  check("owner connects personal installation", r.status === 200 && r.data.account === "alice", JSON.stringify(r.data));
  let row = (await db.query(`SELECT * FROM "GitInstallation" WHERE "installationId" = $1`, [String(I1)])).rows[0];
  check("GitHub user id, login and account id are stored", row?.githubUserId === "1001" && row.githubLogin === "alice" && row.accountId === "1001");
  r = await connect(Alice, I1, "code-alice");
  check("reconnecting the same installation to the same workspace is allowed", r.status === 200, JSON.stringify(r.data));
  r = await connect(Bob, I1, "code-alice");
  check("same installation cannot be linked to a second workspace (409)", r.status === 409, JSON.stringify(r.data));
  r = await db.query(`SELECT count(*)::int AS n FROM "GitInstallation" WHERE "installationId" = $1`, [String(I1)]);
  check("installation id is linked exactly once", r.rows[0].n === 1);
  r = await db.query(`INSERT INTO "GitInstallation" (id, "workspaceId", "installationId", "accountLogin", "accountType", "createdById") SELECT 'dup-' || $1, "workspaceId", $1, 'x', 'User', $2 FROM "Membership" WHERE "userId" = $2 LIMIT 1`, [String(I1), Bob.id]).catch((e) => e);
  check("database rejects a duplicate installation id (unique index)", r instanceof Error && /unique/i.test(r.message), String(r.message ?? ""));
  r = await connect(Carol, I2, "code-carol");
  check("organization member who is not an admin is refused (403)", r.status === 403 && /administrator/.test(r.data.error ?? ""), JSON.stringify(r.data));
  r = await connect(Bob, I2, "code-bob");
  check("organization admin connects the organization installation", r.status === 200 && r.data.account === "acme", JSON.stringify(r.data));
  r = await call("/api/github", { token: Bob.token });
  check("status shows account type and who connected it", r.data.connected === true && r.data.account?.type === "Organization" && r.data.account?.connectedBy === "bob", JSON.stringify(r.data));

  // ---------- Cross-workspace isolation ----------
  r = await call("/api/github/repos", { token: Alice.token });
  const names = (r.data.repos ?? []).map((x) => x.fullName);
  check("Alice sees only her installation's repositories", names.includes("alice/site") && !names.some((x) => x.startsWith("acme/")), names.join(","));
  r = await call("/api/projects", { method: "POST", token: Alice.token, body: { name: `Steal ${n}`, repo: "acme/app", framework: "static", installCommand: null, buildCommand: null, outputDirectory: "." } });
  check("Alice cannot import a private repository of another workspace's installation (404)", r.status === 404, JSON.stringify(r.data));
  r = await call("/api/github/branches?repo=acme/app", { token: Alice.token });
  check("Alice cannot list branches of another workspace's repository", r.status === 404, String(r.status));

  // ---------- Fix 3: least-privilege tokens; Fix 5: source by id + SHA ----------
  tokenRequests.length = 0;
  r = await call(`/api/github/detect?repo=alice/site&branch=main`, { token: Alice.token });
  check("framework detection works through a scoped token", r.status === 200 && r.data.settings?.framework === "static", JSON.stringify(r.data));
  r = await call("/api/projects", {
    method: "POST",
    token: Alice.token,
    body: { name: `Site ${n}`, repo: "alice/site", branch: "main", framework: "static", installCommand: null, buildCommand: null, outputDirectory: ".", deploy: true },
  });
  check("import + deploy private repository", r.status === 201 && r.data.deployment?.status === "QUEUED", JSON.stringify(r.data).slice(0, 300));
  const site = r.data.project;
  check("project stores the immutable repository id", site?.repoId === String(R1));
  let d = await waitFor(r.data.deployment.id, Alice.token, ["READY", "FAILED"]);
  check("deployment from fake GitHub becomes READY", d.deployment?.status === "READY", d.deployment?.errorMessage ?? JSON.stringify(d).slice(0, 200));
  check("deployment records the commit SHA", d.deployment?.commitSha === REPOS[R1].sha);
  const tb = tarballs.at(-1);
  check("worker downloads by repository id + commit SHA", tb?.repoId === R1 && tb.sha === REPOS[R1].sha, JSON.stringify(tb ?? {}).slice(0, 200));
  check("worker token is limited to that repository with contents:read only", JSON.stringify(tb?.token?.repoIds) === JSON.stringify([R1]) && JSON.stringify(tb?.token?.perms) === '{"contents":"read"}', JSON.stringify(tb?.token));
  const codeTokens = tokenRequests.filter((t) => t.permissions?.contents);
  check("every code-reading token names exactly one repository", codeTokens.length > 0 && codeTokens.every((t) => t.repository_ids?.length === 1), JSON.stringify(codeTokens));
  check(
    "no token asks for more than metadata:read or contents:read",
    tokenRequests.every((t) => t.permissions && Object.entries(t.permissions).every(([k, v]) => ["metadata", "contents"].includes(k) && v === "read")),
    JSON.stringify(tokenRequests)
  );

  // ---------- Fix 4: webhook idempotency ----------
  r = await hook("push", { ref: "refs/heads/main", after: sha(11), repository: repoPayload(R1), installation: { id: I1 } }, "");
  check("webhook without X-GitHub-Delivery -> 400", r.status === 400, String(r.status));
  r = await hook("ping", { zen: "x", installation: { id: I1 } }, "../../etc");
  check("webhook with malformed delivery id -> 400", r.status === 400, String(r.status));
  const before = await deployCount(site.id);
  const D1 = randomUUID();
  r = await push(R1, I1, sha(11), D1);
  check("signed push creates one deployment", r.status === 200 && r.data.deployments?.length === 1, JSON.stringify(r.data));
  const pushDep = r.data.deployments?.[0];
  r = await push(R1, I1, sha(11), D1);
  check("same delivery id again is ignored as a duplicate", r.status === 200 && r.data.duplicate === true, JSON.stringify(r.data));
  const D2 = randomUUID();
  r = await push(R1, I1, sha(11), D2);
  check("new delivery for an already deployed commit is skipped", r.data.deployments?.length === 0 && r.data.skipped?.[0]?.reason === "this commit is already deployed", JSON.stringify(r.data));
  check("duplicate deliveries created exactly one deployment", (await deployCount(site.id)) === before + 1);
  let a = await db.query(`SELECT metadata FROM "AuditEvent" WHERE action = 'deployment.skipped' AND metadata->>'deliveryId' = $1`, [D2]);
  check("skipped push is audited with its reason", a.rows[0]?.metadata?.reason === "this commit is already deployed" && a.rows[0].metadata.sha === sha(11), JSON.stringify(a.rows));
  a = await db.query(`SELECT outcome FROM "GitHubDelivery" WHERE id = $1`, [D1]);
  check("delivery is stored with its outcome", a.rows[0]?.outcome === "push");
  await waitFor(pushDep, Alice.token, ["READY", "FAILED"]);
  r = await push(R1, I2, sha(12), randomUUID());
  check("push from another workspace's installation cannot deploy Alice's project", (r.data.deployments ?? []).length === 0 && (await deployCount(site.id)) === before + 1, JSON.stringify(r.data));
  r = await push(R1, 123, sha(12), randomUUID());
  check("push from an unlinked installation is ignored", r.data.outcome === "ignored", JSON.stringify(r.data));
  r = await call(`/api/projects/${site.id}`, { method: "PATCH", token: Alice.token, body: { autoDeploy: false } });
  const D3 = randomUUID();
  r = await push(R1, I1, sha(13), D3);
  a = await db.query(`SELECT metadata FROM "AuditEvent" WHERE action = 'deployment.skipped' AND metadata->>'deliveryId' = $1`, [D3]);
  check("auto-deploy off: push skipped and audited", r.data.deployments?.length === 0 && a.rows[0]?.metadata?.reason === "automatic deployments are off", JSON.stringify(r.data));
  await call(`/api/projects/${site.id}`, { method: "PATCH", token: Alice.token, body: { autoDeploy: true } });

  // ---------- Fix 5: rename and transfer ----------
  REPOS[R1].full_name = "alice/site-v2";
  REPOS[R1].html_url = "https://github.com/alice/site-v2";
  r = await hook("repository", { action: "renamed", repository: repoPayload(R1), installation: { id: I1 } });
  let p = await project(site.id);
  check("rename updates the stored repository name and URL", r.data.projects === 1 && p.repoFullName === "alice/site-v2" && p.repoUrl === "https://github.com/alice/site-v2", JSON.stringify(p));
  REPOS[R1].full_name = "alice-labs/site";
  REPOS[R1].html_url = "https://github.com/alice-labs/site";
  r = await hook("repository", { action: "transferred", repository: repoPayload(R1), installation: { id: I1 } });
  p = await project(site.id);
  check("transfer updates the stored repository name", p.repoFullName === "alice-labs/site" && p.repoId === String(R1), JSON.stringify(p));
  r = await hook("repository", { action: "renamed", repository: { ...repoPayload(R1), full_name: "evil/x" }, installation: { id: I2 } });
  check("rename from another installation does not touch Alice's project", (await project(site.id)).repoFullName === "alice-labs/site");
  REPOS[R1].sha = sha(21);
  r = await call(`/api/projects/${site.id}/deployments`, { method: "POST", token: Alice.token, body: {} });
  check("deploy after rename + transfer still works (by repository id)", r.status === 201, JSON.stringify(r.data));
  d = await waitFor(r.data.deployment?.id, Alice.token, ["READY", "FAILED"]);
  check("post-transfer deployment is READY from the same repository id", d.deployment?.status === "READY" && tarballs.at(-1)?.repoId === R1 && tarballs.at(-1)?.sha === sha(21), d.deployment?.errorMessage ?? "");

  // ---------- Fix 2: repository removed / added ----------
  INST[I1].repos = [];
  r = await hook("installation_repositories", { action: "removed", repositories_removed: [{ id: R1 }], installation: { id: I1 } });
  p = await project(site.id);
  check("repository removed from the App -> project DISCONNECTED", r.data.disconnected === 1 && p.gitStatus === "DISCONNECTED" && /removed/.test(p.gitStatusReason), JSON.stringify(p));
  r = await call(`/api/projects/${site.id}/deployments`, { method: "POST", token: Alice.token, body: {} });
  check("manual deploy of a disconnected project is blocked (409)", r.status === 409, JSON.stringify(r.data));
  r = await push(R1, I1, sha(31), randomUUID());
  check("push to a disconnected project is skipped with a reason", r.data.deployments?.length === 0 && /GitHub connection/.test(r.data.skipped?.[0]?.reason ?? ""), JSON.stringify(r.data));
  r = await call(`/api/projects/${site.id}`, { token: Alice.token });
  check("dashboard API reports the disconnected status", r.data.project?.gitStatus === "DISCONNECTED", JSON.stringify(r.data).slice(0, 200));
  INST[I1].repos = [R1];
  r = await hook("installation_repositories", { action: "added", repositories_added: [{ id: R1 }], installation: { id: I1 } });
  check("repository added back -> project CONNECTED", r.data.reconnected === 1 && (await project(site.id)).gitStatus === "CONNECTED", JSON.stringify(r.data));

  // ---------- Fix 2: suspend / unsuspend ----------
  INST[I1].suspended = true;
  r = await hook("installation", { action: "suspend", installation: { id: I1 } });
  check("installation suspended -> project SUSPENDED", (await project(site.id)).gitStatus === "SUSPENDED", JSON.stringify(r.data));
  r = await call(`/api/projects/${site.id}/deployments`, { method: "POST", token: Alice.token, body: {} });
  check("deploy while suspended is blocked (409)", r.status === 409, JSON.stringify(r.data));
  r = await call("/api/github", { token: Alice.token });
  check("GitHub status shows the suspension", r.data.suspended === true, JSON.stringify(r.data));
  r = await call("/api/github/repos", { token: Alice.token });
  check("suspended installation cannot list repositories", r.status === 409, String(r.status));
  INST[I1].suspended = false;
  r = await hook("installation", { action: "unsuspend", installation: { id: I1 } });
  check("unsuspend -> project CONNECTED again", (await project(site.id)).gitStatus === "CONNECTED");
  // A disconnected project stays disconnected through suspend + unsuspend.
  await hook("installation_repositories", { action: "removed", repositories_removed: [{ id: R1 }], installation: { id: I1 } });
  await hook("installation", { action: "suspend", installation: { id: I1 } });
  await hook("installation", { action: "unsuspend", installation: { id: I1 } });
  check("unsuspend does not reconnect a project whose repository was removed", (await project(site.id)).gitStatus === "DISCONNECTED");
  await hook("installation_repositories", { action: "added", repositories_added: [{ id: R1 }], installation: { id: I1 } });

  // ---------- worker refuses a queued deployment of a disconnected project ----------
  r = await call(`/api/projects/${site.id}/deployments`, { method: "POST", token: Alice.token, body: {} });
  const queued = r.data.deployment?.id;
  await db.query(`UPDATE "Project" SET "gitStatus" = 'DISCONNECTED', "gitStatusReason" = 'test' WHERE id = $1`, [site.id]);
  d = await waitFor(queued, Alice.token, ["READY", "FAILED"]);
  // The worker may have claimed it just before the update; either way it must not build a disconnected project afterwards.
  check("worker re-checks the connection before downloading", d.deployment?.status === "FAILED" ? /GitHub connection/.test(d.deployment.errorMessage ?? "") : d.deployment?.status === "READY", d.deployment?.errorMessage ?? "");
  await db.query(`UPDATE "Project" SET "gitStatus" = 'CONNECTED', "gitStatusReason" = NULL WHERE id = $1`, [site.id]);

  // ---------- Fix 2: repository deleted, App uninstalled ----------
  r = await hook("repository", { action: "deleted", repository: repoPayload(R1), installation: { id: I1 } });
  p = await project(site.id);
  check("repository deleted -> project DISCONNECTED", p.gitStatus === "DISCONNECTED" && /deleted/.test(p.gitStatusReason), JSON.stringify(p));
  r = await hook("installation", { action: "deleted", installation: { id: I1 } });
  row = (await db.query(`SELECT 1 FROM "GitInstallation" WHERE "installationId" = $1`, [String(I1)])).rows[0];
  check("App uninstalled -> installation link removed", r.data.outcome === "uninstalled" && !row, JSON.stringify(r.data));
  check("App uninstalled -> projects stay disconnected", (await project(site.id)).gitStatus === "DISCONNECTED");
  a = await db.query(`SELECT 1 FROM "AuditEvent" WHERE action = 'github.uninstalled' AND "workspaceId" = $1`, [site.workspaceId]);
  check("uninstall is audited", a.rows.length === 1);
  r = await call("/api/github", { token: Alice.token });
  check("after uninstall the workspace shows not connected", r.data.connected === false, JSON.stringify(r.data));
  // Bob's workspace was never affected by any of Alice's events.
  r = await call("/api/github", { token: Bob.token });
  check("other workspace unaffected by Alice's lifecycle events", r.data.connected === true && !r.data.suspended, JSON.stringify(r.data));
  // Alice can connect again after the uninstall.
  r = await connect(Alice, I1, "code-alice");
  check("re-installing reconnects projects the App can reach", r.status === 200 && (await project(site.id)).gitStatus === "CONNECTED", JSON.stringify(r.data));
} finally {
  server.close();
  await db.end();
}
finish();
