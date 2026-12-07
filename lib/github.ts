import { createHmac, createPrivateKey, timingSafeEqual } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { prisma } from "./db";
import { HttpError } from "./http";

/**
 * GitHub App client. Installation tokens are minted on the server per use (cached until shortly before
 * expiry, in memory only) and are never stored or sent to a browser.
 */
const API = "https://api.github.com";
export const REPO_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

export const githubConfigured = () =>
  Boolean(process.env.GITHUB_APP_ID && process.env.GITHUB_APP_PRIVATE_KEY && process.env.GITHUB_APP_SLUG && process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET);

function requireConfigured() {
  if (!githubConfigured()) throw new HttpError(503, "GitHub integration is not configured yet");
}

async function appJwt() {
  requireConfigured();
  const pem = process.env.GITHUB_APP_PRIVATE_KEY!.replace(/\\n/g, "\n");
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256" })
    .setIssuedAt(now - 60)
    .setExpirationTime(now + 540)
    .setIssuer(process.env.GITHUB_APP_ID!)
    .sign(createPrivateKey(pem));
}

type GhInit = { token?: string | null; method?: string; body?: unknown; bearer?: string };

/** Low-level GitHub REST call. Errors become safe HttpErrors (GitHub's own messages are not passed through). */
export async function gh<T>(path: string, init: GhInit = {}): Promise<T> {
  const auth = init.bearer ?? (init.token ? `token ${init.token}` : null);
  const res = await fetch(path.startsWith("http") ? path : API + path, {
    method: init.method ?? "GET",
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "storlytic-cloud",
      ...(auth ? { Authorization: auth } : {}),
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
    cache: "no-store",
  }).catch(() => null);
  if (!res) throw new HttpError(502, "Could not reach GitHub. Please try again.");
  if (res.status === 404) throw new HttpError(404, "Repository or branch not found, or STORLYTIC has no access to it");
  if (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0") throw new HttpError(429, "GitHub rate limit reached. Try again in a few minutes.");
  if (!res.ok) throw new HttpError(502, `GitHub request failed (${res.status})`);
  return (await res.json()) as T;
}

const tokenCache = new Map<string, { token: string; exp: number }>();

export async function installationToken(installationId: string) {
  const hit = tokenCache.get(installationId);
  if (hit && hit.exp - Date.now() > 5 * 60_000) return hit.token;
  const r = await gh<{ token: string; expires_at: string }>(`/app/installations/${encodeURIComponent(installationId)}/access_tokens`, {
    method: "POST",
    bearer: `Bearer ${await appJwt()}`,
  });
  tokenCache.set(installationId, { token: r.token, exp: Date.parse(r.expires_at) });
  return r.token;
}

export async function workspaceToken(workspaceId: string) {
  const inst = await prisma.gitInstallation.findUnique({ where: { workspaceId } });
  return inst && githubConfigured() ? installationToken(inst.installationId) : null;
}

export type RepoInfo = { id: number; full_name: string; private: boolean; default_branch: string; pushed_at: string | null; html_url: string };

/**
 * Access check for a repository: through the workspace's GitHub App installation, or (public repositories only)
 * without a token. Returns the token to use for further calls.
 */
export async function repoAccess(workspaceId: string, fullName: string) {
  if (!REPO_PATTERN.test(fullName)) throw new HttpError(400, "Repository must look like owner/name");
  const token = await workspaceToken(workspaceId);
  if (token) {
    const repo = await gh<RepoInfo>(`/repos/${fullName}`, { token }).catch(() => null);
    if (repo) return { token, repo };
  }
  const repo = await gh<RepoInfo>(`/repos/${fullName}`);
  if (repo.private) throw new HttpError(404, "Repository not found, or STORLYTIC has no access to it");
  return { token: null, repo };
}

export async function latestCommit(fullName: string, branch: string, token: string | null) {
  const c = await gh<{ sha: string; commit: { message: string } }>(`/repos/${fullName}/commits/${encodeURIComponent(branch)}`, { token });
  return { sha: c.sha, message: c.commit.message.split("\n")[0].slice(0, 200) };
}

/** Names in a repository directory, and the parsed package.json if present. */
export async function readRepoDir(fullName: string, ref: string, root: string, token: string | null) {
  const dir = root ? `/${root.split("/").map(encodeURIComponent).join("/")}` : "";
  const items = await gh<{ name: string; type: string }[]>(`/repos/${fullName}/contents${dir}?ref=${encodeURIComponent(ref)}`, { token });
  if (!Array.isArray(items)) throw new HttpError(400, "Root directory is not a folder");
  const files = items.map((i) => (i.type === "dir" ? `${i.name}/` : i.name));
  const text = async (name: string) => {
    if (!files.includes(name)) return null;
    const f = await gh<{ content: string; size: number }>(`/repos/${fullName}/contents${dir}/${name}?ref=${encodeURIComponent(ref)}`, { token });
    return f.size > 512_000 ? null : Buffer.from(f.content, "base64").toString("utf8");
  };
  return { files, packageJson: await text("package.json"), nvmrc: await text(".nvmrc") };
}

/** GitHub's install page for the App, carrying a signed `state`. */
export const installUrl = (state: string) => {
  requireConfigured();
  return `https://github.com/apps/${process.env.GITHUB_APP_SLUG}/installations/new?state=${encodeURIComponent(state)}`;
};

/**
 * Proves that the signed-in GitHub user can access `installationId` ("Request user authorization during
 * installation" must be on). Stops one customer from linking someone else's installation by guessing its id.
 */
export async function verifyInstallationOwnership(code: string, installationId: string) {
  requireConfigured();
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: process.env.GITHUB_CLIENT_ID, client_secret: process.env.GITHUB_CLIENT_SECRET, code }),
  }).catch(() => null);
  const data = (await res?.json().catch(() => null)) as { access_token?: string } | null;
  if (!data?.access_token) throw new HttpError(400, "GitHub authorization failed. Please connect again.");
  const list = await gh<{ installations: { id: number; account: { login: string; type: string } }[] }>("/user/installations?per_page=100", {
    bearer: `Bearer ${data.access_token}`,
  });
  const inst = list.installations.find((i) => String(i.id) === installationId);
  if (!inst) throw new HttpError(403, "This GitHub installation does not belong to your GitHub account");
  return { accountLogin: inst.account.login, accountType: inst.account.type };
}

/** Constant-time check of GitHub's X-Hub-Signature-256 header over the raw request body. */
export function verifyWebhookSignature(raw: string, header: string | null) {
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  if (!secret || !header?.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`);
  const got = Buffer.from(header);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

// ---------- install state (binds the GitHub redirect to the user and workspace that started it) ----------
const stateKey = () => new TextEncoder().encode(process.env.JWT_SECRET ?? "");

export async function signInstallState(userId: string, workspaceId: string) {
  return new SignJWT({ w: workspaceId }).setProtectedHeader({ alg: "HS256" }).setSubject(userId).setAudience("gh-install").setExpirationTime("15m").sign(stateKey());
}

export async function verifyInstallState(state: string, userId: string) {
  try {
    const { payload } = await jwtVerify(state, stateKey(), { audience: "gh-install" });
    if (payload.sub !== userId || typeof payload.w !== "string") throw new Error("mismatch");
    return payload.w;
  } catch {
    throw new HttpError(400, "This GitHub connection link expired or belongs to another account. Please connect again.");
  }
}
