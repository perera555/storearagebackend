import { z } from "zod";
import { prisma } from "@/lib/db";
import { json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { ownedProject } from "@/lib/deploy";
import { EnvInput, maskedEnv, saveEnvVars } from "@/lib/envvars";

export const GET = route(async (request: Request, ctx: RouteContext<"/api/projects/[id]/env">) => {
  const { id } = await ctx.params;
  const { project } = await ownedProject(request, id, "workspace:read");
  const vars = await prisma.envVar.findMany({ where: { projectId: project.id }, orderBy: { key: "asc" } });
  return json({ env: vars.map(maskedEnv) });
});

export const POST = route(async (request: Request, ctx: RouteContext<"/api/projects/[id]/env">) => {
  const { id } = await ctx.params;
  const { user, workspace, project } = await ownedProject(request, id, "project:write");
  const vars = z.array(EnvInput).min(1).max(100).parse(await readJson(request));
  await saveEnvVars(project.id, vars);
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "project.env.updated", target: project.slug, metadata: { keys: vars.map((v) => v.key) } });
  return json({ ok: true });
});
