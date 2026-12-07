import { z } from "zod";
import { prisma } from "@/lib/db";
import { audienceOf, hashPassword, requireSession, revokeSessions } from "@/lib/auth";
import { json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { limit } from "@/lib/ratelimit";
import { requireReauth, sendSecurityNotice } from "@/lib/account";

const Body = z.object({ currentPassword: z.string().max(128), newPassword: z.string().min(8).max(128) });

/** Changes the password and signs out every other session. */
export const POST = route(async (request: Request) => {
  const { user, session } = await requireSession(request, audienceOf(request));
  await limit({ key: `pwchange:user:${user.id}`, limit: 5, windowSec: 15 * 60 });
  const body = Body.parse(await readJson(request));
  await requireReauth(user, { password: body.currentPassword });
  await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(body.newPassword), passwordChangedAt: new Date() } });
  const revoked = await revokeSessions(user.id, session.id);
  await audit({ actorId: user.id, action: "password.changed", target: user.email, metadata: { sessionsRevoked: revoked } });
  await sendSecurityNotice(user, "Password changed", "your password was changed and your other devices were signed out.");
  return json({ ok: true, revoked });
});
