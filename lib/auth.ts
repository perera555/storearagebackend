import { SignJWT, jwtVerify } from "jose";
import bcrypt from "bcryptjs";
import { prisma } from "./db";
import { HttpError } from "./http";
import { clientAgent, clientIp } from "./security";
import type { MemberRole, Session, User } from "./generated/prisma/client";

export type Audience = "user" | "admin";

const ISSUER = "storlytic-backend";
// Session lifetimes match the cookies set by the user (7 days) and admin (8 hours) apps.
const SESSION_TTL_SEC: Record<Audience, number> = { user: 7 * 24 * 3600, admin: 8 * 3600 };
const TOUCH_EVERY_MS = 5 * 60_000;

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

/** Creates a server-side session and returns a JWT that carries its id (`sid`). */
export async function createSession(userId: string, audience: Audience, request: Request) {
  const ttl = SESSION_TTL_SEC[audience];
  const session = await prisma.session.create({
    data: {
      userId,
      audience,
      expiresAt: new Date(Date.now() + ttl * 1000),
      ip: clientIp(request),
      userAgent: clientAgent(request),
    },
  });
  const token = await new SignJWT({ sid: session.id })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime(Math.floor(session.expiresAt.getTime() / 1000))
    .sign(secret());
  return token;
}

/** Short-lived token for the second admin sign-in step (PIN / authenticator code). Not a session. */
export async function signChallenge(userId: string, method: "password" | "pin") {
  return new SignJWT({ m: method })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience("admin-challenge")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(secret());
}

export async function verifyChallenge(token: string) {
  try {
    const { payload } = await jwtVerify(token, secret(), { issuer: ISSUER, audience: "admin-challenge" });
    if (!payload.sub) throw new Error("missing sub");
    return { userId: payload.sub, method: payload.m === "pin" ? ("pin" as const) : ("password" as const) };
  } catch {
    throw new HttpError(401, "Sign-in step expired. Please start again.");
  }
}

/**
 * Verifies the Bearer token, then the session behind it: revoked or expired sessions are
 * rejected even if the JWT itself is still valid. The user is reloaded on every request so
 * suspensions and role changes take effect immediately.
 */
export async function requireSession(request: Request, audience: Audience = "user"): Promise<{ user: User; session: Session }> {
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) throw new HttpError(401, "Not signed in");

  let userId: string;
  let sid: string;
  try {
    const { payload } = await jwtVerify(token, secret(), { issuer: ISSUER, audience });
    if (!payload.sub || typeof payload.sid !== "string") throw new Error("missing claims");
    userId = payload.sub;
    sid = payload.sid;
  } catch {
    throw new HttpError(401, "Session expired or invalid");
  }

  const session = await prisma.session.findUnique({ where: { id: sid }, include: { user: true } });
  const now = new Date();
  if (!session || session.userId !== userId || session.audience !== audience || session.revokedAt || session.expiresAt <= now) {
    throw new HttpError(401, "Session expired or signed out");
  }
  const { user, ...s } = session;
  if (user.status !== "ACTIVE") throw new HttpError(403, "Account suspended");
  if (audience === "admin" && user.role !== "ADMIN") throw new HttpError(403, "Admin access required");

  if (now.getTime() - s.lastSeenAt.getTime() > TOUCH_EVERY_MS) {
    await prisma.session.update({ where: { id: s.id }, data: { lastSeenAt: now } }).catch(() => {});
  }
  return { user, session: s };
}

export async function requireUser(request: Request, audience: Audience = "user") {
  return (await requireSession(request, audience)).user;
}

export const requireAdmin = (request: Request) => requireUser(request, "admin");

/** Ends every active session of a user, optionally keeping one (e.g. the current one). */
export async function revokeSessions(userId: string, exceptSessionId?: string) {
  const r = await prisma.session.updateMany({
    where: { userId, revokedAt: null, ...(exceptSessionId ? { id: { not: exceptSessionId } } : {}) },
    data: { revokedAt: new Date() },
  });
  return r.count;
}

// ---------- Workspace authorization ----------

export type Permission =
  | "workspace:read"
  | "project:write"
  | "project:delete"
  | "file:read"
  | "file:write"
  | "file:delete"
  | "billing:read"
  | "billing:manage"
  | "members:read"
  | "members:manage";

/** Server-side permission matrix. The UI may hide buttons, but only this decides access. */
export const ROLE_PERMISSIONS: Record<MemberRole, readonly Permission[]> = {
  OWNER: ["workspace:read", "project:write", "project:delete", "file:read", "file:write", "file:delete", "billing:read", "billing:manage", "members:read", "members:manage"],
  ADMIN: ["workspace:read", "project:write", "project:delete", "file:read", "file:write", "file:delete", "billing:read", "members:read", "members:manage"],
  MEMBER: ["workspace:read", "project:write", "file:read", "file:write", "file:delete", "members:read"],
  VIEWER: ["workspace:read", "file:read", "members:read"],
};

export const can = (role: MemberRole, permission: Permission) => ROLE_PERMISSIONS[role].includes(permission);

/**
 * Resolves the workspace for this request and checks the caller's role.
 * The workspace comes from the `x-workspace-id` header, or else the user's first workspace.
 * Non-members get 404 (existence is not revealed); members without the permission get 403.
 */
export async function requireWorkspace(request: Request, user: Pick<User, "id">, permission: Permission) {
  const wanted = request.headers.get("x-workspace-id");
  const membership = await prisma.membership.findFirst({
    where: { userId: user.id, ...(wanted ? { workspaceId: wanted } : {}) },
    orderBy: { createdAt: "asc" },
    include: { workspace: true },
  });
  if (!membership) throw new HttpError(404, "Workspace not found");
  if (!can(membership.role, permission)) {
    throw new HttpError(403, "Your role in this workspace does not allow this action");
  }
  return Object.assign(membership.workspace, { memberRole: membership.role });
}

/** When REQUIRE_EMAIL_VERIFICATION=true, actions that create resources or spend money need a verified email. */
export function requireVerifiedEmail(user: Pick<User, "emailVerifiedAt">) {
  if (process.env.REQUIRE_EMAIL_VERIFICATION === "true" && !user.emailVerifiedAt) {
    throw new HttpError(403, "Please verify your email address first. Check your inbox or resend the link.");
  }
}

export function publicUser(u: {
  id: string;
  email: string;
  name: string;
  role: string;
  status: string;
  createdAt: Date;
  emailVerifiedAt?: Date | null;
  mfaEnabledAt?: Date | null;
  adminPinHash?: string | null;
}) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    status: u.status,
    createdAt: u.createdAt,
    emailVerified: Boolean(u.emailVerifiedAt),
    verificationRequired: process.env.REQUIRE_EMAIL_VERIFICATION === "true",
    mfaEnabled: Boolean(u.mfaEnabledAt),
    ...(u.role === "ADMIN" ? { hasAdminPin: Boolean(u.adminPinHash) } : {}),
  };
}

/** Audience of a request to an endpoint shared by both apps (`?audience=admin`). */
export const audienceOf = (request: Request): Audience =>
  new URL(request.url).searchParams.get("audience") === "admin" ? "admin" : "user";
