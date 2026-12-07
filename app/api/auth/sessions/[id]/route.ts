import { prisma } from "@/lib/db";
import { audienceOf, requireSession } from "@/lib/auth";
import { HttpError, json, route } from "@/lib/http";
import { audit } from "@/lib/audit";

/** Signs out one of the caller's own sessions (another device). */
export const DELETE = route(async (request: Request, ctx: RouteContext<"/api/auth/sessions/[id]">) => {
  const { user } = await requireSession(request, audienceOf(request));
  const { id } = await ctx.params;
  const r = await prisma.session.updateMany({ where: { id, userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
  if (r.count === 0) throw new HttpError(404, "Session not found");
  await audit({ actorId: user.id, action: "session.revoked", target: id });
  return json({ ok: true });
});
