// Shared helpers for the build worker and the site router. Runs outside Next.js (on the build/hosting server).
import { createDecipheriv, createSign } from "node:crypto";
import pg from "pg";

export const env = (name, fallback) => {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing environment variable ${name} (see worker/README.md)`);
  return v;
};

export const pool = new pg.Pool({ connectionString: env("DATABASE_URL"), max: Number(process.env.WORKER_DB_POOL ?? 5) });
export const q = (text, params = []) => pool.query(text, params).then((r) => r.rows);

export const BASE_DOMAIN = () => process.env.DEPLOY_BASE_DOMAIN ?? "localhost";
export const urlFor = (label) => (process.env.DEPLOY_URL_TEMPLATE ?? "https://{host}").replace("{host}", `${label}.${BASE_DOMAIN()}`);
export const SITES_DIR = () => env("SITES_DIR");
export const SERVER_FRAMEWORKS = new Set(["nextjs", "node"]);

/** Same format as backend lib/secretbox.ts: v1:iv:tag:data (base64url), AES-256-GCM with SECRETS_ENCRYPTION_KEY. */
export function openSecret(sealed) {
  const key = Buffer.from(env("SECRETS_ENCRYPTION_KEY"), "base64");
  const [v, iv, tag, data] = sealed.split(":");
  if (v !== "v1" || key.length !== 32) throw new Error("cannot decrypt environment variable");
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(data, "base64url")), d.final()]).toString("utf8");
}

/** Decrypted variables of a project for PRODUCTION or PREVIEW. Only ever passed to that project's own container. */
export async function projectEnv(projectId, target) {
  const rows = await q(`SELECT key, "valueEnc" FROM "EnvVar" WHERE "projectId" = $1 AND $2::"EnvTarget" = ANY(targets)`, [projectId, target]);
  return Object.fromEntries(rows.map((r) => [r.key, openSecret(r.valueEnc)]));
}

/** Batched, size-capped writer for DeploymentLog rows. */
export class LogWriter {
  constructor(deploymentId, stream = null, maxLines = 20_000) {
    Object.assign(this, { deploymentId, fixedStream: stream, maxLines, count: 0, buf: [], partial: {} });
    this.timer = setInterval(() => this.flush(), 700);
  }
  line(stream, text) {
    if (this.count >= this.maxLines) return;
    this.count++;
    // Strip ANSI colour codes; cap very long lines.
    this.buf.push([this.fixedStream ?? stream, String(text).replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").slice(0, 4000)]);
    if (this.count === this.maxLines) this.buf.push(["system", `Log limit of ${this.maxLines} lines reached; further output is not stored.`]);
  }
  /** Splits a stdout/stderr chunk into lines, keeping an unfinished last line for the next chunk. */
  chunk(stream, data) {
    const text = (this.partial[stream] ?? "") + data.toString("utf8");
    const parts = text.split(/\r?\n|\r/);
    this.partial[stream] = parts.pop();
    for (const p of parts) this.line(stream, p);
  }
  system(text) {
    this.line("system", text);
  }
  async flush() {
    for (const [s, rest] of Object.entries(this.partial)) if (rest) (this.line(s, rest), (this.partial[s] = ""));
    if (!this.buf.length) return;
    const rows = this.buf.splice(0);
    await q(`INSERT INTO "DeploymentLog" ("deploymentId", stream, line) SELECT $1, unnest($2::text[]), unnest($3::text[])`, [
      this.deploymentId,
      rows.map((r) => r[0]),
      rows.map((r) => r[1]),
    ]).catch(() => {}); // the deployment may have been deleted with its project
  }
  async close() {
    clearInterval(this.timer);
    await this.flush();
  }
}

// ---------- GitHub App (installation tokens are minted here, never given to customer containers) ----------
function appJwt() {
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const body = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({ iat: now - 60, exp: now + 540, iss: env("GITHUB_APP_ID") })}`;
  const sig = createSign("RSA-SHA256").update(body).sign(env("GITHUB_APP_PRIVATE_KEY").replace(/\\n/g, "\n"), "base64url");
  return `${body}.${sig}`;
}

// A local fake GitHub may be used only by the development runner (tests); production always uses GitHub.
export const GITHUB_API = (process.env.WORKER_RUNNER === "process" && process.env.GITHUB_API_URL) || "https://api.github.com";

/** Token limited to ONE repository with contents:read only. */
export async function installationToken(installationId, repoId) {
  const r = await fetch(`${GITHUB_API}/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${appJwt()}`, "User-Agent": "storlytic-worker", "Content-Type": "application/json" },
    body: JSON.stringify({ repository_ids: [Number(repoId)], permissions: { contents: "read" } }),
  });
  if (!r.ok) throw new Error(`GitHub refused an access token (${r.status}). Is the GitHub App still installed?`);
  return (await r.json()).token;
}
