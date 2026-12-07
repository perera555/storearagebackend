import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireUser, requireWorkspace } from "@/lib/auth";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";

const Patch = z.object({ role: z.enum(["ADMIN", "MEMBER", "VIEWER"]) });

async function target(request: Request, userId: string) {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "members:manage");
  const member = await prisma.membership.findUnique({ where: { workspaceId_userId: { workspaceId: workspace.id, userId } } });
  if (!member) throw new HttpError(404, "Member not found");
  if (member.role === "OWNER") throw new HttpError(403, "The workspace owner cannot be changed or removed");
  // Workspace admins manage members and viewers; only the owner manages admins.
  if (member.role === "ADMIN" && workspace.memberRole !== "OWNER") throw new HttpError(403, "Only the owner can change another admin");
  return { user, workspace, member };
}

/** Changes a member's role. Only the owner can grant ADMIN. */
export const PATCH = route(async (request: Request, ctx: RouteContext<"/api/workspace/members/[userId]">) => {
  const { userId } = await ctx.params;
  const { user, workspace, member } = await target(request, userId);
  const { role } = Patch.parse(await readJson(request));
  if (role === "ADMIN" && workspace.memberRole !== "OWNER") throw new HttpError(403, "Only the owner can make someone an admin");
  await prisma.membership.update({ where: { id: member.id }, data: { role } });
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "member.role_changed", target: userId, metadata: { from: member.role, to: role } });
  return json({ ok: true });
});

export const DELETE = route(async (request: Request, ctx: RouteContext<"/api/workspace/members/[userId]">) => {
  const { userId } = await ctx.params;
  const { user, workspace, member } = await target(request, userId);
  await prisma.membership.delete({ where: { id: member.id } });
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "member.removed", target: userId });
  return json({ ok: true });
});
