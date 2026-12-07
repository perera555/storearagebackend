import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { isGrantActive } from "@/lib/entitlements";
import { json, route } from "@/lib/http";

export const GET = route(async (request: Request) => {
  await requireAdmin(request);
  const q = new URL(request.url).searchParams.get("q")?.trim() ?? "";

  const users = await prisma.user.findMany({
    where: q
      ? { OR: [{ email: { contains: q, mode: "insensitive" } }, { name: { contains: q, mode: "insensitive" } }] }
      : undefined,
    orderBy: { createdAt: "desc" },
    take: 200,
    include: {
      ownedWorkspaces: {
        take: 1,
        orderBy: { createdAt: "asc" },
        include: { grants: { orderBy: { createdAt: "desc" } }, _count: { select: { projects: true } } },
      },
    },
  });

  return json({
    users: users.map((u) => {
      const ws = u.ownedWorkspaces[0];
      const grant = ws?.grants.find((g) => isGrantActive(g)) ?? null;
      return {
        id: u.id,
        name: u.name,
        email: u.email,
        role: u.role,
        status: u.status,
        createdAt: u.createdAt,
        lastLoginAt: u.lastLoginAt,
        workspace: ws
          ? {
              id: ws.id,
              name: ws.name,
              plan: ws.plan,
              projects: ws._count.projects,
              storageUsedMb: ws.storageUsedMb,
              grant: grant ? { id: grant.id, label: grant.label, expiresAt: grant.expiresAt } : null,
            }
          : null,
      };
    }),
  });
});
