import { prisma } from "@/lib/db";
import { requireUser, requireWorkspace } from "@/lib/auth";
import { json, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { githubConfigured } from "@/lib/github";
import { deploymentsEnabled } from "@/lib/deploy";
import { projectsWhere, setGitStatus } from "@/lib/git-status";

export const GET = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "workspace:read");
  const inst = await prisma.gitInstallation.findUnique({ where: { workspaceId: workspace.id } });
  return json({
    configured: githubConfigured(),
    deploymentsEnabled: deploymentsEnabled(),
    connected: Boolean(inst),
    suspended: Boolean(inst?.suspendedAt),
    account: inst ? { login: inst.accountLogin, type: inst.accountType, connectedBy: inst.githubLogin, connectedAt: inst.createdAt } : null,
    manageUrl: inst
      ? inst.accountType === "Organization"
        ? `https://github.com/organizations/${inst.accountLogin}/settings/installations/${inst.installationId}`
        : `https://github.com/settings/installations/${inst.installationId}`
      : null,
  });
});

/** Unlinks GitHub from this workspace. Projects keep their settings; private repositories can no longer be built. */
export const DELETE = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "members:manage");
  await prisma.gitInstallation.deleteMany({ where: { workspaceId: workspace.id } });
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "github.disconnected" });
  return json({ ok: true });
});
