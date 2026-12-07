import { z } from "zod";
import { audienceOf, requireSession, revokeSessions } from "@/lib/auth";
import { json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";

const Body = z.object({ keepCurrent: z.boolean().default(false) });

/** "Sign out everywhere". With keepCurrent, this device stays signed in. */
export const POST = route(async (request: Request) => {
  const { user, session } = await requireSession(request, audienceOf(request));
  const { keepCurrent } = Body.parse(await readJson(request).catch(() => ({})));
  const count = await revokeSessions(user.id, keepCurrent ? session.id : undefined);
  await audit({ actorId: user.id, action: "session.revoked_all", metadata: { count, keepCurrent } });
  return json({ ok: true, revoked: count });
});
