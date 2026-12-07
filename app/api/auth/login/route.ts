import { z } from "zod";
import { prisma } from "@/lib/db";
import { publicUser, signToken, verifyPassword } from "@/lib/auth";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";

const Body = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1).max(128),
  audience: z.enum(["user", "admin"]).default("user"),
});

export const POST = route(async (request: Request) => {
  const body = Body.parse(await readJson(request));

  const user = await prisma.user.findUnique({ where: { email: body.email } });
  const ok = user ? await verifyPassword(body.password, user.passwordHash) : false;
  if (!user || !ok) throw new HttpError(401, "Invalid email or password");
  if (user.status !== "ACTIVE") throw new HttpError(403, "This account is suspended. Contact support.");
  if (body.audience === "admin" && user.role !== "ADMIN") {
    throw new HttpError(403, "This account does not have admin access");
  }

  await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  await audit({ actorId: user.id, action: `${body.audience}.login`, target: user.email });

  const token = await signToken(user.id, body.audience);
  return json({ token, user: publicUser(user) });
});
