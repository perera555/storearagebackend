import { prisma } from "@/lib/db";
import { requireUser, requireWorkspace } from "@/lib/auth";
import { HttpError, json, route } from "@/lib/http";
import { audit } from "@/lib/audit";

export const DELETE = route(async (request: Request, ctx: RouteContext<"/api/workspace/invites/[id]">) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "members:manage");
  const { id } = await ctx.params;
  const r = await prisma.workspaceInvite.updateMany({ where: { id, workspaceId: workspace.id, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date() } });
  if (r.count === 0) throw new HttpError(404, "Invitation not found");
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "member.invite_revoked", target: id });
  return json({ ok: true });
});
