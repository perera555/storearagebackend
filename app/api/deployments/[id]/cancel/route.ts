import { prisma } from "@/lib/db";
import { HttpError, json, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { ownedDeployment } from "@/lib/deploy";

/** Queued: cancelled at once. Building: the worker stops the build within a few seconds. */
export const POST = route(async (request: Request, ctx: RouteContext<"/api/deployments/[id]/cancel">) => {
  const { id } = await ctx.params;
  const { user, workspace, deployment } = await ownedDeployment(request, id, "project:write");
  const queued = await prisma.deployment.updateMany({ where: { id: deployment.id, status: "QUEUED" }, data: { status: "CANCELED", finishedAt: new Date() } });
  if (!queued.count) {
    const building = await prisma.deployment.updateMany({ where: { id: deployment.id, status: "BUILDING" }, data: { cancelRequested: true } });
    if (!building.count) throw new HttpError(409, "Only queued or building deployments can be cancelled");
  }
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "deployment.canceled", target: deployment.project.slug, metadata: { deploymentId: deployment.id } });
  return json({ ok: true });
});
