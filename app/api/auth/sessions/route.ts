import { prisma } from "@/lib/db";
import { audienceOf, requireSession } from "@/lib/auth";
import { json, route } from "@/lib/http";

/** The caller's active sessions (both apps), newest first. */
export const GET = route(async (request: Request) => {
  const { user, session } = await requireSession(request, audienceOf(request));
  const sessions = await prisma.session.findMany({
    where: { userId: user.id, revokedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { lastSeenAt: "desc" },
    select: { id: true, audience: true, createdAt: true, lastSeenAt: true, expiresAt: true, ip: true, userAgent: true },
  });
  return json({ sessions: sessions.map((s) => ({ ...s, current: s.id === session.id })) });
});
