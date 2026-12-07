import { prisma } from "@/lib/db";
import { requireUser, requireWorkspace } from "@/lib/auth";
import { json, route } from "@/lib/http";
import { publicDeployment } from "@/lib/deploy";

/** Recent deployments across the workspace, plus status counts for the overview. */
export const GET = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "workspace:read");
  const [list, groups] = await Promise.all([
    prisma.deployment.findMany({ where: { workspaceId: workspace.id }, orderBy: { createdAt: "desc" }, take: 50, include: { project: true } }),
    prisma.deployment.groupBy({ by: ["status"], where: { workspaceId: workspace.id }, _count: true }),
  ]);
  const counts = Object.fromEntries(groups.map((g) => [g.status, g._count]));
  return json({ deployments: list.map(({ project, ...d }) => publicDeployment(d, project)), counts });
});
