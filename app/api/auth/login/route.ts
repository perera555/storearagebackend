import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { publicUser, signToken, verifyPassword } from "@/lib/auth";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";

const Body = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1).max(128),
  audience: z.enum(["user", "admin"]).default("user"),
  pin: z.string().trim().max(32).optional(),
});

const MAX_ADMIN_FAILURES = 5;
const LOCK_MINUTES = 15;

/** Admin PIN (second factor) comes from the ADMIN_PIN env var — never from code. */
function pinMatches(given: string | undefined) {
  const expected = process.env.ADMIN_PIN ?? "";
  if (!expected) return true; // PIN not configured: password-only admin login
  const a = Buffer.from(given ?? "");
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const POST = route(async (request: Request) => {
  const body = Body.parse(await readJson(request));
  const isAdmin = body.audience === "admin";

  if (isAdmin) {
    // Lockout after repeated failures, stored in the DB so it works across serverless instances.
    const recentFailures = await prisma.auditEvent.count({
      where: {
        action: "admin.login.failed",
        target: body.email,
        createdAt: { gt: new Date(Date.now() - LOCK_MINUTES * 60_000) },
      },
    });
    if (recentFailures >= MAX_ADMIN_FAILURES) {
      throw new HttpError(429, `Too many failed attempts. Try again in ${LOCK_MINUTES} minutes.`);
    }
  }

  const user = await prisma.user.findUnique({ where: { email: body.email } });
  const passwordOk = user ? await verifyPassword(body.password, user.passwordHash) : false;
  const ok = passwordOk && (!isAdmin || (user?.role === "ADMIN" && pinMatches(body.pin)));

  if (!user || !ok) {
    if (isAdmin) {
      await audit({ actorId: user?.id ?? null, action: "admin.login.failed", target: body.email });
      throw new HttpError(401, "Invalid email, password or PIN");
    }
    throw new HttpError(401, "Invalid email or password");
  }
  if (user.status !== "ACTIVE") throw new HttpError(403, "This account is suspended. Contact support.");

  await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  await audit({ actorId: user.id, action: `${body.audience}.login`, target: user.email });

  const token = await signToken(user.id, body.audience);
  return json({ token, user: publicUser(user) });
});
