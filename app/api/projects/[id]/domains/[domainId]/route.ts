import { prisma } from "@/lib/db";
import { HttpError, json, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { ownedProject } from "@/lib/deploy";

export const DELETE = route(async (request: Request, ctx: RouteContext<"/api/projects/[id]/domains/[domainId]">) => {
  const { id, domainId } = await ctx.params;
  const { user, workspace, project } = await ownedProject(request, id, "project:write");
  const d = await prisma.domain.findFirst({ where: { id: domainId, projectId: project.id } });
  if (!d) throw new HttpError(404, "Domain not found");
  await prisma.domain.delete({ where: { id: d.id } });
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "domain.removed", target: d.hostname });
  return json({ ok: true });
});
