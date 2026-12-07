import { z } from "zod";
import { requireAdmin } from "@/lib/auth";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { limit } from "@/lib/ratelimit";
import { regenerateRecoveryCodes, verifySecondFactor } from "@/lib/account";

const Body = z.object({ code: z.string().trim().max(10) });

/** Replaces all recovery codes (old ones stop working). Needs a current authenticator code. */
export const POST = route(async (request: Request) => {
  const user = await requireAdmin(request);
  await limit({ key: `mfa-manage:user:${user.id}`, limit: 5, windowSec: 5 * 60 });
  if (!user.mfaEnabledAt) throw new HttpError(400, "Two-factor authentication is not on");
  const { code } = Body.parse(await readJson(request));
  if (!(await verifySecondFactor(user, { code }))) throw new HttpError(401, "Invalid or already used code");
  const recoveryCodes = await regenerateRecoveryCodes(user.id);
  await audit({ actorId: user.id, action: "admin.mfa.recovery_codes_regenerated", target: user.email });
  return json({ recoveryCodes });
});
