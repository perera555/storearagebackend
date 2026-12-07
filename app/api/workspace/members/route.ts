import { prisma } from "@/lib/db";
import { requireUser, requireWorkspace } from "@/lib/auth";
import { json, route } from "@/lib/http";

export const GET = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "members:read");
  const members = await prisma.membership.findMany({
    where: { workspaceId: workspace.id },
    orderBy: { createdAt: "asc" },
    include: { user: { select: { id: true, name: true, email: true } } },
  });
  return json({ members: members.map((m) => ({ userId: m.userId, name: m.user.name, email: m.user.email, role: m.role, since: m.createdAt })) });
});
