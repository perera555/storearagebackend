import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { HttpError, json, readJson, route } from "@/lib/http";
import { limit } from "@/lib/ratelimit";
import { requireReauth } from "@/lib/account";
import { encryptSecret, newTotpSecret, otpauthUri } from "@/lib/totp";

const Body = z.object({ password: z.string().max(128).optional(), pin: z.string().max(32).optional() });

/**
 * Starts authenticator setup. The secret is shown once here so it can be added to an app;
 * it is stored encrypted and only becomes active after /enable confirms a code.
 */
export const POST = route(async (request: Request) => {
  const user = await requireAdmin(request);
  await limit({ key: `mfa-setup:user:${user.id}`, limit: 5, windowSec: 15 * 60 });
  if (user.mfaEnabledAt) throw new HttpError(409, "Two-factor authentication is already on. Turn it off first to replace it.");
  await requireReauth(user, Body.parse(await readJson(request)));
  const secret = newTotpSecret();
  await prisma.user.update({ where: { id: user.id }, data: { mfaSecretEnc: encryptSecret(secret), mfaLastStep: null } });
  return json({ secret, otpauthUri: otpauthUri(secret, user.email) });
});
