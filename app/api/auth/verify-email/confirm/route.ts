import { z } from "zod";
import { prisma } from "@/lib/db";
import { json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { limit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/security";
import { consumeToken } from "@/lib/account";

const Body = z.object({ token: z.string().min(20).max(200) });

/** Public: the link from the email. Works once, within 24 hours. */
export const POST = route(async (request: Request) => {
  await limit({ key: `verify:ip:${clientIp(request)}`, limit: 20, windowSec: 15 * 60 });
  const { token } = Body.parse(await readJson(request));
  const userId = await consumeToken(token, "VERIFY_EMAIL");
  const user = await prisma.user.update({ where: { id: userId }, data: { emailVerifiedAt: new Date() } });
  await audit({ actorId: user.id, action: "user.email_verified", target: user.email });
  return json({ ok: true });
});
