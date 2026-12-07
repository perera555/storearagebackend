import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { json, route } from "@/lib/http";
import { PLANS, PLAN_TIERS } from "@/lib/plans";

export const GET = route(async (request: Request) => {
  await requireAdmin(request);
  const now = new Date();

  const [users, suspended, admins, workspaces, projects, pendingRequests, activeGrants, byPlan, usage] =
    await Promise.all([
      prisma.user.count(),
      prisma.user.count({ where: { status: "SUSPENDED" } }),
      prisma.user.count({ where: { role: "ADMIN" } }),
      prisma.workspace.count(),
      prisma.project.count(),
      prisma.upgradeRequest.count({ where: { status: "PENDING" } }),
      prisma.capacityGrant.count({
        where: { revokedAt: null, startsAt: { lte: now }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      }),
      prisma.workspace.groupBy({ by: ["plan"], _count: { _all: true } }),
      prisma.workspace.aggregate({ _sum: { storageUsedMb: true, transferUsedMb: true, buildMinutesUsed: true } }),
    ]);

  const planCounts = Object.fromEntries(PLAN_TIERS.map((t) => [t, 0])) as Record<string, number>;
  for (const row of byPlan) planCounts[row.plan] = row._count._all;
  const mrrUsd = PLAN_TIERS.reduce((sum, t) => sum + planCounts[t] * PLANS[t].priceUsd, 0);

  return json({
    users,
    suspended,
    admins,
    workspaces,
    projects,
    pendingRequests,
    activeGrants,
    planCounts,
    estimatedMrrUsd: mrrUsd,
    usage: {
      storageGb: (usage._sum.storageUsedMb ?? 0) / 1024,
      transferGb: (usage._sum.transferUsedMb ?? 0) / 1024,
      buildMinutes: usage._sum.buildMinutesUsed ?? 0,
    },
  });
});
