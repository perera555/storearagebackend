import { prisma } from "@/lib/db";
import { json, route } from "@/lib/http";
import { ownedDeployment, publicDeployment, publicProject } from "@/lib/deploy";

/** Deployment status plus log lines after `?after=<id>` (for live polling). `?stream=runtime` returns runtime logs. */
export const GET = route(async (request: Request, ctx: RouteContext<"/api/deployments/[id]">) => {
  const { id } = await ctx.params;
  const { deployment } = await ownedDeployment(request, id, "workspace:read");
  const sp = new URL(request.url).searchParams;
  const after = Number(sp.get("after") ?? 0) || 0;
  const runtime = sp.get("stream") === "runtime";
  const logs = await prisma.deploymentLog.findMany({
    where: { deploymentId: deployment.id, id: { gt: after }, ...(runtime ? { stream: "runtime" } : { stream: { not: "runtime" } }) },
    orderBy: { id: "asc" },
    take: 2000,
    select: { id: true, createdAt: true, stream: true, line: true },
  });
  const { project, ...d } = deployment;
  return json({ deployment: publicDeployment(d, project), project: publicProject(project), logs });
});
