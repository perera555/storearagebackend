import { z } from "zod";
import { prisma } from "@/lib/db";
import { hashPassword, revokeSessions } from "@/lib/auth";
import { json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { limit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/security";
import { consumeToken, sendSecurityNotice } from "@/lib/account";

const Body = z.object({ token: z.string().min(20).max(200), password: z.string().min(8).max(128) });

/** Sets a new password from an emailed link, then signs the account out everywhere. */
export const POST = route(async (request: Request) => {
  await limit({ key: `reset:ip:${clientIp(request)}`, limit: 10, windowSec: 15 * 60 });
  const body = Body.parse(await readJson(request));
  const userId = await consumeToken(body.token, "RESET_PASSWORD");
  const before = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { emailVerifiedAt: true } });
  const user = await prisma.user.update({
    where: { id: userId },
    // Clicking the emailed link also proves the email address.
    data: { passwordHash: await hashPassword(body.password), passwordChangedAt: new Date(), emailVerifiedAt: before.emailVerifiedAt ?? new Date() },
  });
  const revoked = await revokeSessions(user.id);
  await audit({ actorId: user.id, action: "password.reset", target: user.email, metadata: { sessionsRevoked: revoked } });
  await sendSecurityNotice(user, "Password changed", "your password was reset and all devices were signed out.");
  return json({ ok: true });
});
