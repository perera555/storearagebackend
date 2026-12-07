import { requireUser, requireWorkspace } from "@/lib/auth";
import { HttpError, json, route } from "@/lib/http";
import { readRepoDir, repoAccess } from "@/lib/github";
import { readLocalDir } from "@/lib/deploy";
import { detectFramework } from "@/lib/frameworks";

const ROOT_PATTERN = /^(?!.*\.\.)(?!\/)[A-Za-z0-9._\-/]{0,200}$/;

/** Detects framework, package manager, commands, output folder and Node.js version for repo@branch/root. */
export const GET = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "workspace:read");
  const sp = new URL(request.url).searchParams;
  const repo = sp.get("repo") ?? "";
  const branch = sp.get("branch") ?? "main";
  const root = (sp.get("root") ?? "").replace(/^\.\/?|\/$/g, "");
  if (!ROOT_PATTERN.test(root)) throw new HttpError(400, "Invalid root directory");
  const dir = repo.startsWith("local:")
    ? readLocalDir(repo.slice(6), root)
    : await repoAccess(workspace.id, repo).then(({ token, repo: info }) => readRepoDir(info.full_name, branch, root, token));
  return json({ settings: detectFramework(dir.files, dir.packageJson, dir.nvmrc), files: dir.files.slice(0, 50) });
});
