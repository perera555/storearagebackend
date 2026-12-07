import { z } from "zod";
import { prisma } from "@/lib/db";
import { json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { hit, limit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/security";
import { sendResetEmail } from "@/lib/account";

const Body = z.object({ email: z.string().trim().toLowerCase().email().max(160) });

/** Always answers the same way, so it cannot be used to find out which emails have accounts. */
export const POST = route(async (request: Request) => {
  await limit({ key: `forgot:ip:${clientIp(request)}`, limit: 5, windowSec: 15 * 60 });
  const { email } = Body.parse(await readJson(request));

  const perEmail = await hit({ key: `forgot:email:${email}`, limit: 3, windowSec: 3600 });
  const user = perEmail.allowed ? await prisma.user.findUnique({ where: { email } }) : null;
  if (user && user.status === "ACTIVE") {
    await sendResetEmail(user);
    await audit({ actorId: user.id, action: "password.reset_requested", target: user.email });
  }
  return json({ ok: true, message: "If an account exists for this email, a reset link has been sent." });
});
