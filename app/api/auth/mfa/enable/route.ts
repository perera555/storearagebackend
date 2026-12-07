import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireSession, revokeSessions } from "@/lib/auth";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { limit } from "@/lib/ratelimit";
import { regenerateRecoveryCodes, sendSecurityNotice } from "@/lib/account";
import { decryptSecret, verifyTotp } from "@/lib/totp";

const Body = z.object({ code: z.string().trim().max(10) });

/** Confirms the first code from the app, turns MFA on and returns 10 recovery codes (shown once). */
export const POST = route(async (request: Request) => {
  const { user, session } = await requireSession(request, "admin");
  await limit({ key: `mfa-manage:user:${user.id}`, limit: 5, windowSec: 5 * 60 });
  if (user.mfaEnabledAt) throw new HttpError(409, "Two-factor authentication is already on");
  if (!user.mfaSecretEnc) throw new HttpError(400, "Start setup first");
  const { code } = Body.parse(await readJson(request));
  const step = verifyTotp(decryptSecret(user.mfaSecretEnc), code, null);
  if (step === null) throw new HttpError(400, "That code is not correct. Check the time on your phone and try again.");

  await prisma.user.update({ where: { id: user.id }, data: { mfaEnabledAt: new Date(), mfaLastStep: step } });
  const recoveryCodes = await regenerateRecoveryCodes(user.id);
  await revokeSessions(user.id, session.id);
  await audit({ actorId: user.id, action: "admin.mfa.enabled", target: user.email });
  await sendSecurityNotice(user, "Two-factor authentication turned on", "an authenticator app is now required when you sign in to the admin panel.");
  return json({ ok: true, recoveryCodes });
});
