import { requireAdmin, revokeSessions } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { HttpError, json, route } from "@/lib/http";
import { audit } from "@/lib/audit";

/** Admin: active session count for a customer. */
export const GET = route(async (request: Request, ctx: RouteContext<"/api/admin/users/[id]/sessions">) => {
  await requireAdmin(request);
  const { id } = await ctx.params;
  const sessions = await prisma.session.findMany({
    where: { userId: id, revokedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { lastSeenAt: "desc" },
    select: { id: true, audience: true, createdAt: true, lastSeenAt: true, ip: true, userAgent: true },
  });
  return json({ sessions });
});

/** Admin: sign a customer out everywhere (e.g. suspected account takeover). */
export const DELETE = route(async (request: Request, ctx: RouteContext<"/api/admin/users/[id]/sessions">) => {
  const admin = await requireAdmin(request);
  const { id } = await ctx.params;
  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) throw new HttpError(404, "User not found");
  const count = await revokeSessions(id);
  await audit({ actorId: admin.id, action: "admin.user.sessions_revoked", target: user.email, metadata: { count } });
  return json({ ok: true, revoked: count });
});
