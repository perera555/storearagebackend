import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireVerifiedEmail } from "@/lib/auth";
import { json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { createDeployment, ownedProject, publicDeployment } from "@/lib/deploy";

export const GET = route(async (request: Request, ctx: RouteContext<"/api/projects/[id]/deployments">) => {
  const { id } = await ctx.params;
  const { project } = await ownedProject(request, id, "workspace:read");
  const list = await prisma.deployment.findMany({ where: { projectId: project.id }, orderBy: { createdAt: "desc" }, take: 100 });
  return json({ deployments: list.map((d) => publicDeployment(d, project)) });
});

const Body = z.object({ target: z.enum(["PRODUCTION", "PREVIEW"]).optional(), branch: z.string().trim().min(1).max(100).optional() });

/** Deploys the latest commit of a branch (default: the production branch). */
export const POST = route(async (request: Request, ctx: RouteContext<"/api/projects/[id]/deployments">) => {
  const { id } = await ctx.params;
  const { user, workspace, project } = await ownedProject(request, id, "project:write");
  requireVerifiedEmail(user);
  const body = Body.parse((await readJson(request).catch(() => ({}))) ?? {});
  const branch = body.branch ?? project.branch;
  const target = body.target ?? (branch === project.branch ? "PRODUCTION" : "PREVIEW");
  const d = await createDeployment({ project, target, branch, trigger: "manual", userId: user.id });
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "deployment.created", target: project.slug, metadata: { deploymentId: d.id, target } });
  return json({ deployment: publicDeployment(d, project) }, 201);
});
