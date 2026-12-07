import { z } from "zod";
import { prisma } from "@/lib/db";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { ownedProject, publicDeployment, publicProject } from "@/lib/deploy";
import { BuildFields } from "@/lib/build-fields";

export const GET = route(async (request: Request, ctx: RouteContext<"/api/projects/[id]">) => {
  const { id } = await ctx.params;
  const { project } = await ownedProject(request, id, "workspace:read");
  const [deployments, production] = await Promise.all([
    prisma.deployment.findMany({ where: { projectId: project.id }, orderBy: { createdAt: "desc" }, take: 30 }),
    project.productionDeploymentId ? prisma.deployment.findUnique({ where: { id: project.productionDeploymentId } }) : null,
  ]);
  return json({
    project: publicProject(project),
    production: production ? publicDeployment(production, project) : null,
    deployments: deployments.map((d) => publicDeployment(d, project)),
  });
});

const Patch = z
  .object({
    name: z.string().trim().min(2).max(60),
    branch: z.string().trim().min(1).max(100),
    autoDeploy: z.boolean(),
    ...BuildFields,
  })
  .partial();

export const PATCH = route(async (request: Request, ctx: RouteContext<"/api/projects/[id]">) => {
  const { id } = await ctx.params;
  const { user, workspace, project } = await ownedProject(request, id, "project:write");
  const data = Patch.parse(await readJson(request));
  if (!Object.keys(data).length) throw new HttpError(400, "Nothing to update");
  const updated = await prisma.project.update({ where: { id: project.id }, data });
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "project.updated", target: project.slug, metadata: { fields: Object.keys(data) } });
  return json({ project: publicProject(updated) });
});

export const DELETE = route(async (request: Request, ctx: RouteContext<"/api/projects/[id]">) => {
  const { id } = await ctx.params;
  const { user, workspace, project } = await ownedProject(request, id, "project:delete");
  // Deployments, logs, variables and domains are removed with it; a running build stops when its row is gone.
  await prisma.project.delete({ where: { id: project.id } });
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "project.deleted", target: project.slug });
  return json({ ok: true });
});
