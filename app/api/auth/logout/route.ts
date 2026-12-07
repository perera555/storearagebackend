import { prisma } from "@/lib/db";
import { audienceOf, requireSession } from "@/lib/auth";
import { json, route } from "@/lib/http";

/** Ends the current session (the token stops working immediately). */
export const POST = route(async (request: Request) => {
  const { session } = await requireSession(request, audienceOf(request));
  await prisma.session.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
  return json({ ok: true });
});
