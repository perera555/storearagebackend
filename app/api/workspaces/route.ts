import { prisma } from "@/lib/db";
import { requireUser } from "@/lib/auth";
import { json, route } from "@/lib/http";

/** Workspaces the caller belongs to, with their role. Send `x-workspace-id` to act in one. */
export const GET = route(async (request: Request) => {
  const user = await requireUser(request);
  const memberships = await prisma.membership.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: "asc" },
    include: { workspace: { select: { id: true, name: true, slug: true, plan: true } } },
  });
  return json({ workspaces: memberships.map((m) => ({ ...m.workspace, role: m.role })) });
});
