import { createHmac, createPrivateKey, timingSafeEqual } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { prisma } from "./db";
import { HttpError } from "./http";

/**
 * GitHub App client. Installation tokens are minted on the server per use, scoped to the smallest
 * set of repositories and permissions needed, cached in memory only, and never stored or sent to a browser.
 */
// The API host can point at a local fake GitHub for tests, never on Vercel / in production.
const devOverride = !process.env.VERCEL && process.env.NODE_ENV !== "production";
const API = (devOverride && process.env.GITHUB_API_URL) || "https://api.github.com";
const WEB = (devOverride && process.env.GITHUB_WEB_URL) || "https://github.com";
export const REPO_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const enc = encodeURIComponent;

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
  const res = await fetch(API + path, {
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

// ---------- installation tokens (least privilege) ----------
export type TokenScope = { repositoryIds?: number[]; permissions: Record<string, "read"> };
/** Enough to list an installation's repositories; no code access. */
export const LIST_SCOPE: TokenScope = { permissions: { metadata: "read" } };
/** Read-only access to the code of one repository. */
export const repoScope = (repoId: number | string): TokenScope => ({ repositoryIds: [Number(repoId)], permissions: { contents: "read" } });

const tokenCache = new Map<string, { token: string; exp: number }>();

export async function installationToken(installationId: string, scope: TokenScope) {
  const key = `${installationId}|${scope.repositoryIds?.join(",") ?? "*"}|${JSON.stringify(scope.permissions)}`;
  const hit = tokenCache.get(key);
  if (hit && hit.exp - Date.now() > 5 * 60_000) return hit.token;
  const r = await gh<{ token: string; expires_at: string }>(`/app/installations/${enc(installationId)}/access_tokens`, {
    method: "POST",
    bearer: `Bearer ${await appJwt()}`,
    body: { ...(scope.repositoryIds ? { repository_ids: scope.repositoryIds } : {}), permissions: scope.permissions },
  });
  tokenCache.set(key, { token: r.token, exp: Date.parse(r.expires_at) });
  return r.token;
}

/** The workspace's installation, or null. A suspended installation cannot be used. */
export async function activeInstallation(workspaceId: string) {
  const inst = await prisma.gitInstallation.findUnique({ where: { workspaceId } });
  if (!inst || !githubConfigured()) return null;
  if (inst.suspendedAt) throw new HttpError(409, "GitHub access for this workspace is suspended. Unsuspend the STORLYTIC app on GitHub.");
  return inst;
}

/** Token for listing the workspace's repositories (metadata only). */
export async function workspaceToken(workspaceId: string) {
  const inst = await activeInstallation(workspaceId);
  return inst ? installationToken(inst.installationId, LIST_SCOPE) : null;
}

export type RepoInfo = { id: number; full_name: string; private: boolean; default_branch: string; pushed_at: string | null; html_url: string };

/**
 * Access check for a repository by name (import): through the workspace's own installation, or for public
 * repositories without a token. Returns a token scoped to that one repository (contents: read).
 */
export async function repoAccess(workspaceId: string, fullName: string) {
  if (!REPO_PATTERN.test(fullName)) throw new HttpError(400, "Repository must look like owner/name");
  const inst = await activeInstallation(workspaceId);
  if (inst) {
    const listToken = await installationToken(inst.installationId, LIST_SCOPE);
    const repo = await gh<RepoInfo>(`/repos/${fullName}`, { token: listToken }).catch(() => null);
    if (repo) return { repo, token: await installationToken(inst.installationId, repoScope(repo.id)) };
  }
  const repo = await gh<RepoInfo>(`/repos/${fullName}`);
  if (repo.private) throw new HttpError(404, "Repository not found, or STORLYTIC has no access to it");
  return { repo, token: null };
}

/** Same, by the immutable GitHub repository id (existing projects survive renames and transfers). */
export async function repoAccessById(workspaceId: string, repoId: string) {
  if (!/^\d{1,20}$/.test(repoId)) throw new HttpError(400, "Invalid repository id");
  const inst = await activeInstallation(workspaceId);
  if (inst) {
    const token = await installationToken(inst.installationId, repoScope(repoId)).catch(() => null);
    const repo = token ? await gh<RepoInfo>(`/repositories/${repoId}`, { token }).catch(() => null) : null;
    if (repo && token) return { repo, token };
  }
  const repo = await gh<RepoInfo>(`/repositories/${repoId}`);
  if (repo.private) throw new HttpError(404, "Repository not found, or STORLYTIC has no access to it");
  return { repo, token: null };
}

export async function latestCommit(repoId: number | string, branch: string, token: string | null) {
  const c = await gh<{ sha: string; commit: { message: string } }>(`/repositories/${repoId}/commits/${enc(branch)}`, { token });
  return { sha: c.sha, message: c.commit.message.split("\n")[0].slice(0, 200) };
}

/** Names in a repository directory, and the parsed package.json if present. */
export async function readRepoDir(repoId: number | string, ref: string, root: string, token: string | null) {
  const dir = root ? `/${root.split("/").map(enc).join("/")}` : "";
  const items = await gh<{ name: string; type: string }[]>(`/repositories/${repoId}/contents${dir}?ref=${enc(ref)}`, { token });
  if (!Array.isArray(items)) throw new HttpError(400, "Root directory is not a folder");
  const files = items.map((i) => (i.type === "dir" ? `${i.name}/` : i.name));
  const text = async (name: string) => {
    if (!files.includes(name)) return null;
    const f = await gh<{ content: string; size: number }>(`/repositories/${repoId}/contents${dir}/${name}?ref=${enc(ref)}`, { token });
    return f.size > 512_000 ? null : Buffer.from(f.content, "base64").toString("utf8");
  };
  return { files, packageJson: await text("package.json"), nvmrc: await text(".nvmrc") };
}

/** GitHub's install page for the App, carrying a signed `state`. */
export const installUrl = (state: string) => {
  requireConfigured();
  return `${WEB}/apps/${process.env.GITHUB_APP_SLUG}/installations/new?state=${enc(state)}`;
};

type UserInstallation = { id: number; account: { login: string; id: number; type: string } };

/**
 * Proves the signed-in GitHub user may connect `installationId` ("Request user authorization during
 * installation" must be on): a personal account must be the user's own; an organization requires the user
 * to be an active admin of it. Org members, collaborators and strangers are refused.
 */
export async function verifyInstallationOwnership(code: string, installationId: string) {
  requireConfigured();
  const res = await fetch(`${WEB}/login/oauth/access_token`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: process.env.GITHUB_CLIENT_ID, client_secret: process.env.GITHUB_CLIENT_SECRET, code }),
  }).catch(() => null);
  const data = (await res?.json().catch(() => null)) as { access_token?: string } | null;
  if (!data?.access_token) throw new HttpError(400, "GitHub authorization failed. Please connect again.");
  const bearer = `Bearer ${data.access_token}`;
  const me = await gh<{ id: number; login: string }>("/user", { bearer });
  const list = await gh<{ installations: UserInstallation[] }>("/user/installations?per_page=100", { bearer });
  const inst = list.installations.find((i) => String(i.id) === installationId);
  if (!inst) throw new HttpError(403, "This GitHub installation does not belong to your GitHub account");
  if (inst.account.type === "Organization") {
    const m = await gh<{ state: string; role: string }>(`/user/memberships/orgs/${enc(inst.account.login)}`, { bearer }).catch(() => null);
    if (!m || m.state !== "active" || m.role !== "admin") {
      throw new HttpError(403, `Only an administrator of the ${inst.account.login} GitHub organization can connect it`);
    }
  } else if (inst.account.id !== me.id) {
    throw new HttpError(403, `Only the owner of the ${inst.account.login} GitHub account can connect it`);
  }
  return {
    accountLogin: inst.account.login,
    accountType: inst.account.type,
    accountId: String(inst.account.id),
    githubUserId: String(me.id),
    githubLogin: me.login,
  };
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
