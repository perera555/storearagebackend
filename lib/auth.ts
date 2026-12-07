import { SignJWT, jwtVerify } from "jose";
import bcrypt from "bcryptjs";
import { prisma } from "./db";
import { HttpError } from "./http";

export type Audience = "user" | "admin";

const ISSUER = "storlytic-backend";
const TOKEN_TTL = "7d";

function secret() {
  const value = process.env.JWT_SECRET;
  if (!value || value.length < 32) {
    throw new Error("JWT_SECRET must be set and at least 32 characters long");
  }
  return new TextEncoder().encode(value);
}

export async function hashPassword(password: string) {
  return bcrypt.hash(password, 12);
}

export async function verifyPassword(password: string, hash: string) {
  return bcrypt.compare(password, hash);
}

export async function signToken(userId: string, audience: Audience) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime(TOKEN_TTL)
    .sign(secret());
}

/**
 * Verifies the Bearer token and reloads the user from the database on every
 * request, so suspensions and role changes take effect immediately.
 */
export async function requireUser(request: Request, audience: Audience = "user") {
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) throw new HttpError(401, "Not signed in");

  let userId: string;
  try {
    const { payload } = await jwtVerify(token, secret(), { issuer: ISSUER, audience });
    if (!payload.sub) throw new Error("missing sub");
    userId = payload.sub;
  } catch {
    throw new HttpError(401, "Session expired or invalid");
  }

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new HttpError(401, "Account not found");
  if (user.status !== "ACTIVE") throw new HttpError(403, "Account suspended");
  if (audience === "admin" && user.role !== "ADMIN") throw new HttpError(403, "Admin access required");
  return user;
}

export const requireAdmin = (request: Request) => requireUser(request, "admin");

/** The user's own workspace (each account gets one personal workspace on sign-up). */
export async function requireWorkspace(userId: string) {
  const membership = await prisma.membership.findFirst({
    where: { userId },
    orderBy: { createdAt: "asc" },
    include: { workspace: true },
  });
  if (!membership) throw new HttpError(404, "Workspace not found");
  return membership.workspace;
}

export function publicUser(u: { id: string; email: string; name: string; role: string; status: string; createdAt: Date }) {
  return { id: u.id, email: u.email, name: u.name, role: u.role, status: u.status, createdAt: u.createdAt };
}
