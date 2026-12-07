import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { json, route } from "@/lib/http";

export const GET = route(async (request: Request) => {
  await requireAdmin(request);
  const events = await prisma.auditEvent.findMany({
    orderBy: { createdAt: "desc" },
    take: 200,
    include: { actor: { select: { name: true, email: true } }, workspace: { select: { name: true } } },
  });
  return json({ events });
});
