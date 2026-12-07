import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { limit } from "@/lib/ratelimit";
import { requireReauth, sendSecurityNotice, verifySecondFactor } from "@/lib/account";

const Body = z.object({
  password: z.string().max(128).optional(),
  pin: z.string().max(32).optional(),
  code: z.string().trim().max(10).optional(),
  recoveryCode: z.string().trim().max(40).optional(),
});

/** Turns MFA off. Needs the password (or PIN) and a current code or recovery code. */
export const POST = route(async (request: Request) => {
  const user = await requireAdmin(request);
  await limit({ key: `mfa-manage:user:${user.id}`, limit: 5, windowSec: 5 * 60 });
  if (!user.mfaEnabledAt) throw new HttpError(400, "Two-factor authentication is not on");
  const body = Body.parse(await readJson(request));
  await requireReauth(user, body);
  if (!(await verifySecondFactor(user, body))) throw new HttpError(401, "Invalid or already used code");
  await prisma.$transaction([
    prisma.user.update({ where: { id: user.id }, data: { mfaEnabledAt: null, mfaSecretEnc: null, mfaLastStep: null } }),
    prisma.mfaRecoveryCode.deleteMany({ where: { userId: user.id } }),
  ]);
  await audit({ actorId: user.id, action: "admin.mfa.disabled", target: user.email });
  await sendSecurityNotice(user, "Two-factor authentication turned off", "your admin account no longer asks for an authenticator code.");
  return json({ ok: true });
});
