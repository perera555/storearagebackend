import { z } from "zod";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { limit } from "@/lib/ratelimit";
import { PIN_PATTERN, requireReauth, sendSecurityNotice } from "@/lib/account";

const Set = z.object({
  currentPassword: z.string().max(128),
  pin: z.string().trim().regex(PIN_PATTERN, "PIN must be 4 to 12 digits"),
});
const Remove = z.object({ currentPassword: z.string().max(128) });

/** Sets (or replaces) the admin's personal sign-in PIN. Stored as a bcrypt hash. */
export const POST = route(async (request: Request) => {
  const user = await requireAdmin(request);
  await limit({ key: `pin-change:user:${user.id}`, limit: 5, windowSec: 15 * 60 });
  const body = Set.parse(await readJson(request));
  await requireReauth(user, { password: body.currentPassword });
  await prisma.user.update({ where: { id: user.id }, data: { adminPinHash: await bcrypt.hash(body.pin, 12) } });
  await audit({ actorId: user.id, action: "admin.pin.set", target: user.email });
  await sendSecurityNotice(user, "Admin PIN changed", "a sign-in PIN was set for your admin account.");
  return json({ ok: true });
});

export const DELETE = route(async (request: Request) => {
  const user = await requireAdmin(request);
  await limit({ key: `pin-change:user:${user.id}`, limit: 5, windowSec: 15 * 60 });
  const body = Remove.parse(await readJson(request));
  await requireReauth(user, { password: body.currentPassword });
  await prisma.user.update({ where: { id: user.id }, data: { adminPinHash: null } });
  await audit({ actorId: user.id, action: "admin.pin.removed", target: user.email });
  return json({ ok: true });
});
