import { z } from "zod";
import { prisma } from "@/lib/db";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { randomToken } from "@/lib/security";
import { baseDomain, ownedProject } from "@/lib/deploy";
import { HOSTNAME, cnameTarget, domainView } from "@/lib/domains";

export const GET = route(async (request: Request, ctx: RouteContext<"/api/projects/[id]/domains">) => {
  const { id } = await ctx.params;
  const { project } = await ownedProject(request, id, "workspace:read");
  const list = await prisma.domain.findMany({ where: { projectId: project.id }, orderBy: { createdAt: "asc" } });
  return json({ domains: list.map(domainView), cnameTarget: cnameTarget() });
});

export const POST = route(async (request: Request, ctx: RouteContext<"/api/projects/[id]/domains">) => {
  const { id } = await ctx.params;
  const { user, workspace, project } = await ownedProject(request, id, "project:write");
  const { hostname } = z.object({ hostname: z.string().trim().toLowerCase() }).parse(await readJson(request));
  if (!HOSTNAME.test(hostname)) throw new HttpError(400, "Enter a domain like www.example.com");
  if (hostname === baseDomain() || hostname.endsWith(`.${baseDomain()}`)) throw new HttpError(400, "This address is managed by STORLYTIC");
  if ((await prisma.domain.count({ where: { projectId: project.id } })) >= 10) throw new HttpError(400, "At most 10 domains per project");
  if (await prisma.domain.findUnique({ where: { hostname } })) throw new HttpError(409, "This domain is already added to a project");
  const d = await prisma.domain.create({ data: { projectId: project.id, hostname, verificationToken: `storlytic-verify=${randomToken(18)}` } });
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "domain.added", target: hostname });
  return json({ domain: domainView(d) }, 201);
});
