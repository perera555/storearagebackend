import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { json, route } from "@/lib/http";

export const GET = route(async (request: Request) => {
  await requireAdmin(request);
  const requests = await prisma.upgradeRequest.findMany({
    orderBy: [{ status: "asc" }, { createdAt: "desc" }],
    take: 200,
    include: {
      workspace: { select: { id: true, name: true, plan: true } },
      requestedBy: { select: { id: true, name: true, email: true } },
      decidedBy: { select: { name: true } },
    },
  });
  return json({ requests });
});
