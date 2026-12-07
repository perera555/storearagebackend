import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireUser, requireWorkspace } from "@/lib/auth";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { limit } from "@/lib/ratelimit";
import { LIST_SCOPE, gh, installationToken, verifyInstallState, verifyInstallationOwnership, type RepoInfo } from "@/lib/github";
import { projectsWhere, setGitStatus } from "@/lib/git-status";

const Body = z.object({ installationId: z.string().regex(/^\d{1,20}$/), state: z.string().min(10), code: z.string().min(5).max(200) });

/**
 * Links a GitHub App installation to the workspace that started the flow. Requires: the STORLYTIC session,
 * the signed state for this user + workspace, and proof that the GitHub user owns the account (or is an
 * admin of the organization). An installation can belong to only one workspace.
 */
export const POST = route(async (request: Request) => {
  const user = await requireUser(request);
  await limit({ key: `gh-callback:user:${user.id}`, limit: 10, windowSec: 900 });
  const body = Body.parse(await readJson(request));
  const workspaceId = await verifyInstallState(body.state, user.id);
  const workspace = await requireWorkspace(new Request(request.url, { headers: { "x-workspace-id": workspaceId } }), user, "members:manage");
  if (workspace.id !== workspaceId) throw new HttpError(403, "Workspace mismatch");

  const owner = await verifyInstallationOwnership(body.code, body.installationId);
  const taken = await prisma.gitInstallation.findUnique({ where: { installationId: body.installationId } });
  if (taken && taken.workspaceId !== workspaceId) {
    await audit({ actorId: user.id, workspaceId, action: "github.connect.refused", target: owner.accountLogin, metadata: { reason: "installation linked to another workspace" } });
    throw new HttpError(409, "This GitHub account is already connected to another STORLYTIC workspace. Disconnect it there first.");
  }

  const data = { installationId: body.installationId, ...owner, suspendedAt: null, createdById: user.id };
  try {
    await prisma.gitInstallation.upsert({ where: { workspaceId }, create: { workspaceId, ...data }, update: data });
  } catch (e) {
    if ((e as { code?: string }).code === "P2002") throw new HttpError(409, "This GitHub account is already connected to another STORLYTIC workspace.");
    throw e;
  }

  // Projects whose repositories this installation can reach are connected again.
  const token = await installationToken(body.installationId, LIST_SCOPE);
  const ids: string[] = [];
  for (let page = 1; page <= 5; page++) {
    const r = await gh<{ repositories: RepoInfo[]; total_count: number }>(`/installation/repositories?per_page=100&page=${page}`, { token });
    ids.push(...r.repositories.map((x) => String(x.id)));
    if (ids.length >= r.total_count || !r.repositories.length) break;
  }
  const reconnected = ids.length ? await setGitStatus(projectsWhere([workspaceId], ids), "CONNECTED", null) : 0;

  await audit({ actorId: user.id, workspaceId, action: "github.connected", target: owner.accountLogin, metadata: { githubUser: owner.githubLogin, accountType: owner.accountType, reconnected } });
  return json({ ok: true, account: owner.accountLogin });
});
