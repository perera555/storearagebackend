import { prisma } from "@/lib/db";
import { HttpError, json, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { ownedProject } from "@/lib/deploy";

export const DELETE = route(async (request: Request, ctx: RouteContext<"/api/projects/[id]/env/[envId]">) => {
  const { id, envId } = await ctx.params;
  const { user, workspace, project } = await ownedProject(request, id, "project:write");
  const r = await prisma.envVar.deleteMany({ where: { id: envId, projectId: project.id } });
  if (!r.count) throw new HttpError(404, "Variable not found");
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "project.env.deleted", target: project.slug });
  return json({ ok: true });
});
