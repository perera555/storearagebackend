import { z } from "zod";
import { prisma } from "@/lib/db";
import { createSession, publicUser, verifyChallenge } from "@/lib/auth";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { clearLimits, limit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/security";
import { sendSecurityNotice, verifySecondFactor } from "@/lib/account";

const Body = z.object({
  challenge: z.string().min(10).max(2000),
  code: z.string().trim().max(10).optional(),
  recoveryCode: z.string().trim().max(40).optional(),
});

/** Second admin sign-in step: authenticator code or a single-use recovery code. */
export const POST = route(async (request: Request) => {
  const body = Body.parse(await readJson(request));
  const { userId, method } = await verifyChallenge(body.challenge);
  const ip = clientIp(request);
  await limit(
    { key: `mfa:user:${userId}`, limit: 5, windowSec: 5 * 60 },
    { key: `mfa:ip:${ip}`, limit: 20, windowSec: 15 * 60 },
  );

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || user.role !== "ADMIN" || user.status !== "ACTIVE") throw new HttpError(401, "Sign-in step expired. Please start again.");

  if (!(await verifySecondFactor(user, body))) {
    await audit({ actorId: user.id, action: "admin.mfa.failed", target: user.email, metadata: { ip } });
    throw new HttpError(401, "Invalid or already used code");
  }

  await clearLimits([`mfa:user:${userId}`]); // only failed attempts count towards the limit
  const usedRecovery = !body.code && Boolean(body.recoveryCode);
  await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  await audit({ actorId: user.id, action: "admin.login", target: user.email, metadata: { method, mfa: usedRecovery ? "recovery-code" : "totp", ip } });
  await sendSecurityNotice(
    user,
    usedRecovery ? "Recovery code used to sign in" : "New admin sign-in",
    usedRecovery ? `a recovery code was used to sign in to your admin account from IP ${ip}. Generate new codes if you are running low.` : `your admin account signed in from IP ${ip}.`,
  );
  const token = await createSession(user.id, "admin", request);
  return json({ token, user: publicUser(user) });
});
