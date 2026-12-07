import { requireUser } from "@/lib/auth";
import { json, route } from "@/lib/http";
import { limit } from "@/lib/ratelimit";
import { sendVerificationEmail } from "@/lib/account";

/** Sends a new verification link to the signed-in user (the previous link stops working). */
export const POST = route(async (request: Request) => {
  const user = await requireUser(request);
  if (user.emailVerifiedAt) return json({ ok: true, alreadyVerified: true });
  await limit({ key: `verify-send:user:${user.id}`, limit: 3, windowSec: 15 * 60 });
  await sendVerificationEmail(user);
  return json({ ok: true });
});
