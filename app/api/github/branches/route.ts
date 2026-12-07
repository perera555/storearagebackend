import { requireUser, requireWorkspace } from "@/lib/auth";
import { json, route } from "@/lib/http";
import { gh, repoAccess } from "@/lib/github";
import { readLocalDir } from "@/lib/deploy";

export const GET = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "workspace:read");
  const repo = new URL(request.url).searchParams.get("repo") ?? "";
  if (repo.startsWith("local:")) {
    readLocalDir(repo.slice(6), "");
    return json({ branches: ["main"], defaultBranch: "main", private: false });
  }
  const { token, repo: info } = await repoAccess(workspace.id, repo);
  const branches = await gh<{ name: string }[]>(`/repositories/${info.id}/branches?per_page=100`, { token });
  return json({ branches: branches.map((b) => b.name), defaultBranch: info.default_branch, private: info.private });
});
