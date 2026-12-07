import { readdirSync } from "node:fs";
import path from "node:path";
import { requireUser, requireWorkspace } from "@/lib/auth";
import { HttpError, json, route } from "@/lib/http";
import { gh, workspaceToken, type RepoInfo } from "@/lib/github";
import { localSourcesAllowed } from "@/lib/deploy";

/** Repositories the workspace's GitHub App installation can access, newest push first, filtered by `q`. */
export const GET = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "workspace:read");
  const q = (new URL(request.url).searchParams.get("q") ?? "").toLowerCase().trim();
  const local = localSourcesAllowed()
    ? readdirSync(path.join(process.cwd(), "worker", "fixtures")).map((n) => ({
        id: `local:${n}`,
        fullName: `local:${n}`,
        private: false,
        defaultBranch: "main",
        pushedAt: null as string | null,
      }))
    : [];
  const token = await workspaceToken(workspace.id);
  if (!token && !local.length) throw new HttpError(409, "Connect GitHub first");
  const repos: RepoInfo[] = [];
  for (let page = 1; token && page <= 5; page++) {
    const r = await gh<{ repositories: RepoInfo[]; total_count: number }>(`/installation/repositories?per_page=100&page=${page}`, { token });
    repos.push(...r.repositories);
    if (repos.length >= r.total_count || !r.repositories.length) break;
  }
  const list = [
    ...local,
    ...repos
      .sort((a, b) => Date.parse(b.pushed_at ?? "0") - Date.parse(a.pushed_at ?? "0"))
      .map((r) => ({ id: String(r.id), fullName: r.full_name, private: r.private, defaultBranch: r.default_branch, pushedAt: r.pushed_at })),
  ].filter((r) => !q || r.fullName.toLowerCase().includes(q));
  return json({ repos: list.slice(0, 100) });
});
