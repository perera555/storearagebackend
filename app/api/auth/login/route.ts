import { z } from "zod";
import { prisma } from "@/lib/db";
import { createSession, publicUser, signChallenge, verifyPassword } from "@/lib/auth";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { clearLimits, hit, limit, peek } from "@/lib/ratelimit";
import { clientIp } from "@/lib/security";
import { sendSecurityNotice, verifyAdminPin } from "@/lib/account";

const Body = z.object({
  email: z.string().trim().toLowerCase().email(),
  audience: z.enum(["user", "admin"]).default("user"),
  // Admins sign in with either their password or their personal PIN.
  method: z.enum(["password", "pin"]).default("password"),
  password: z.string().max(128).optional(),
  pin: z.string().trim().max(32).optional(),
});

export const POST = route(async (request: Request) => {
  const body = Body.parse(await readJson(request));
  const isAdmin = body.audience === "admin";
  const ip = clientIp(request);
  const emailKey = `login:${body.audience}:email:${body.email}`;
  if (!isAdmin && body.method !== "password") throw new HttpError(400, "Customers sign in with a password");

  // Temporary lockouts only (windows expire). Password and PIN have separate counters, so
  // guessing PINs can never block the password sign-in of the same admin (and vice versa).
  await limit({ key: `login:${body.audience}:ip:${ip}`, limit: isAdmin ? 10 : 30, windowSec: 15 * 60 });
  if (body.method === "password") await limit({ key: emailKey, limit: 10, windowSec: 15 * 60 });

  // A PIN can be short (4+ digits), so PIN sign-in has its own, stricter limits:
  // 5 attempts per hour, and after 10 wrong PINs in 24 hours the PIN method is blocked for
  // the rest of that day. Password sign-in keeps working, so this never locks an admin out.
  const pinHourKey = `login:admin:pin:email:${body.email}`;
  const pinDayRule = { key: `login:admin:pinfail:email:${body.email}`, limit: 10, windowSec: 24 * 3600 };
  if (isAdmin && body.method === "pin") {
    await limit({ key: pinHourKey, limit: 5, windowSec: 3600 });
    const day = await peek(pinDayRule);
    if (!day.allowed) {
      throw new HttpError(429, "PIN sign-in is blocked for today after too many wrong PINs. Sign in with your password instead.", {
        "Retry-After": String(day.retryAfter),
      });
    }
  }

  const user = await prisma.user.findUnique({ where: { email: body.email } });
  let ok = false;
  if (user && (!isAdmin || user.role === "ADMIN")) {
    ok = body.method === "pin" ? await verifyAdminPin(user, body.pin) : await verifyPassword(body.password ?? "", user.passwordHash);
  }

  if (!user || !ok) {
    if (isAdmin && body.method === "pin") await hit(pinDayRule);
    if (isAdmin) {
      await audit({ actorId: user?.id ?? null, action: "admin.login.failed", target: body.email, metadata: { method: body.method, ip } });
      throw new HttpError(401, body.method === "pin" ? "Invalid email or PIN" : "Invalid email or password");
    }
    throw new HttpError(401, "Invalid email or password");
  }
  if (user.status !== "ACTIVE") throw new HttpError(403, "This account is suspended. Contact support.");
  await clearLimits([emailKey, pinHourKey]);

  // Admins with an authenticator app must complete a second step.
  if (isAdmin && user.mfaEnabledAt) {
    return json({ mfaRequired: true, challenge: await signChallenge(user.id, body.method) });
  }
  if (isAdmin && process.env.ADMIN_REQUIRE_MFA === "true") {
    throw new HttpError(403, "Two-factor authentication is required for admins. Ask another admin to help you set it up.");
  }

  await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  await audit({ actorId: user.id, action: `${body.audience}.login`, target: user.email, metadata: { method: body.method, ip } });
  if (isAdmin) await sendSecurityNotice(user, "New admin sign-in", `your admin account signed in from IP ${ip}.`);
  const token = await createSession(user.id, body.audience, request);
  return json({ token, user: publicUser(user) });
});
