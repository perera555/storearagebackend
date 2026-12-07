import { prisma } from "@/lib/db";
import { HttpError, json, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { ownedDeployment, publicProject } from "@/lib/deploy";

/** Instant rollback / promote: points the production address at an earlier READY deployment. No rebuild. */
export const POST = route(async (request: Request, ctx: RouteContext<"/api/deployments/[id]/promote">) => {
  const { id } = await ctx.params;
  const { user, workspace, deployment } = await ownedDeployment(request, id, "project:write");
  if (deployment.status !== "READY") throw new HttpError(409, "Only a ready deployment can be made production");
  const project = await prisma.project.update({ where: { id: deployment.projectId }, data: { productionDeploymentId: deployment.id, status: "READY" } });
  await audit({
    actorId: user.id,
    workspaceId: workspace.id,
    action: "deployment.promoted",
    target: project.slug,
    metadata: { deploymentId: deployment.id, previous: deployment.project.productionDeploymentId },
  });
  return json({ project: publicProject(project) });
});
