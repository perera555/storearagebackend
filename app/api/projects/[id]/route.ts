import { prisma } from "@/lib/db";
import { requireUser, requireWorkspace, type Permission } from "@/lib/auth";
import { HttpError, json, route } from "@/lib/http";
import { audit } from "@/lib/audit";

async function ownedProject(request: Request, id: string, permission: Permission) {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, permission);
  // Tenant isolation: the project must belong to the caller's workspace.
  const project = await prisma.project.findFirst({ where: { id, workspaceId: workspace.id } });
  if (!project) throw new HttpError(404, "Project not found");
  return { user, workspace, project };
}

export const GET = route(async (request: Request, ctx: RouteContext<"/api/projects/[id]">) => {
  const { id } = await ctx.params;
  const { project } = await ownedProject(request, id, "workspace:read");
  return json({ project });
});

export const DELETE = route(async (request: Request, ctx: RouteContext<"/api/projects/[id]">) => {
  const { id } = await ctx.params;
  const { user, workspace, project } = await ownedProject(request, id, "project:delete");
  await prisma.project.delete({ where: { id: project.id } });
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "project.deleted", target: project.slug });
  return json({ ok: true });
});
