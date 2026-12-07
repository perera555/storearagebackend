import { randomInt } from "node:crypto";
import bcrypt from "bcryptjs";
import { prisma } from "./db";
import { HttpError } from "./http";
import { appUrl, layout, sendMail } from "./mailer";
import { randomToken, sha256 } from "./security";
import { verifyPassword } from "./auth";
import { decryptSecret, verifyTotp } from "./totp";
import type { AuthTokenType, User } from "./generated/prisma/client";

const TOKEN_TTL_MIN: Record<AuthTokenType, number> = { VERIFY_EMAIL: 24 * 60, RESET_PASSWORD: 30 };

/** Issues a one-time token (only its hash is stored). Older unused tokens of the same type stop working. */
export async function issueToken(userId: string, type: AuthTokenType) {
  const token = randomToken();
  await prisma.$transaction([
    prisma.authToken.updateMany({ where: { userId, type, usedAt: null }, data: { usedAt: new Date() } }),
    prisma.authToken.create({
      data: { userId, type, tokenHash: sha256(token), expiresAt: new Date(Date.now() + TOKEN_TTL_MIN[type] * 60_000) },
    }),
  ]);
  return token;
}

/** Consumes a token exactly once. Throws the same error for unknown, used and expired tokens. */
export async function consumeToken(token: string, type: AuthTokenType) {
  const row = await prisma.authToken.findUnique({ where: { tokenHash: sha256(token) } });
  const invalid = new HttpError(400, "This link is invalid or has expired. Please request a new one.");
  if (!row || row.type !== type || row.usedAt || row.expiresAt <= new Date()) throw invalid;
  const claimed = await prisma.authToken.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date() } });
  if (claimed.count !== 1) throw invalid; // lost a race with a concurrent use
  return row.userId;
}

export async function sendVerificationEmail(user: Pick<User, "id" | "email" | "name">) {
  const token = await issueToken(user.id, "VERIFY_EMAIL");
  const url = `${appUrl()}/verify-email?token=${encodeURIComponent(token)}`;
  const body = layout(
    "Confirm your email address",
    `Hi ${user.name}, please confirm that ${user.email} is your email address. The link is valid for 24 hours.`,
    { label: "Verify email", url },
    "If you did not create a STORLYTIC Cloud account, you can ignore this email.",
  );
  await sendMail({ to: user.email, subject: "Verify your STORLYTIC Cloud email", ...body });
}

export async function sendResetEmail(user: Pick<User, "id" | "email" | "name">) {
  const token = await issueToken(user.id, "RESET_PASSWORD");
  const url = `${appUrl()}/reset-password?token=${encodeURIComponent(token)}`;
  const body = layout(
    "Reset your password",
    `Hi ${user.name}, we received a request to reset the password for ${user.email}. The link is valid for 30 minutes and works once.`,
    { label: "Choose a new password", url },
    "If you did not ask for this, ignore this email — your password stays the same.",
  );
  await sendMail({ to: user.email, subject: "Reset your STORLYTIC Cloud password", ...body });
}

export async function sendSecurityNotice(user: Pick<User, "email" | "name">, title: string, detail: string) {
  const body = layout(title, `Hi ${user.name}, ${detail}`, undefined, "If this was not you, reset your password immediately and contact support.");
  await sendMail({ to: user.email, subject: `STORLYTIC Cloud security: ${title}`, ...body }).catch(() => {});
}

export const PIN_PATTERN = /^\d{4,12}$/;

export async function verifyAdminPin(user: Pick<User, "adminPinHash">, pin: string | undefined) {
  if (!pin || !user.adminPinHash || !PIN_PATTERN.test(pin)) return false;
  return bcrypt.compare(pin, user.adminPinHash);
}

/** Re-authentication for sensitive changes: current password, or the admin's personal PIN. */
export async function requireReauth(user: User, creds: { password?: string; pin?: string }) {
  const ok = (creds.password && (await verifyPassword(creds.password, user.passwordHash))) || (await verifyAdminPin(user, creds.pin));
  if (!ok) throw new HttpError(401, "Your current password (or PIN) is incorrect");
}

/** Checks a TOTP code (with replay protection) or a single-use recovery code. */
export async function verifySecondFactor(user: User, input: { code?: string; recoveryCode?: string }) {
  if (!user.mfaSecretEnc || !user.mfaEnabledAt) return false;
  if (input.code) {
    const step = verifyTotp(decryptSecret(user.mfaSecretEnc), input.code.trim(), user.mfaLastStep);
    if (step === null) return false;
    // Atomically record the step so the same code cannot be used twice.
    const r = await prisma.user.updateMany({
      where: { id: user.id, OR: [{ mfaLastStep: null }, { mfaLastStep: { lt: step } }] },
      data: { mfaLastStep: step },
    });
    return r.count === 1;
  }
  if (input.recoveryCode) {
    const hash = sha256(normaliseRecoveryCode(input.recoveryCode));
    const r = await prisma.mfaRecoveryCode.updateMany({ where: { userId: user.id, codeHash: hash, usedAt: null }, data: { usedAt: new Date() } });
    return r.count === 1;
  }
  return false;
}

const RECOVERY_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"; // no look-alike characters (62 bits per code)
const normaliseRecoveryCode = (c: string) => c.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Creates 10 new recovery codes (replacing old ones). The plain codes are returned once. */
export async function regenerateRecoveryCodes(userId: string) {
  const codes = Array.from({ length: 10 }, () => {
    const raw = Array.from({ length: 12 }, () => RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)]).join("");
    return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
  });
  await prisma.$transaction([
    prisma.mfaRecoveryCode.deleteMany({ where: { userId } }),
    prisma.mfaRecoveryCode.createMany({ data: codes.map((c) => ({ userId, codeHash: sha256(normaliseRecoveryCode(c)) })) }),
  ]);
  return codes;
}
