// Operator recovery for a locked-out administrator (lost authenticator AND recovery codes,
// or a forgotten PIN). Needs direct database access, so it cannot be triggered over the web.
//
//   npm run admin:recover -- admin@example.com
//
// Effects: turns off MFA and deletes recovery codes, removes the personal PIN, clears
// sign-in rate limits for the email, signs the account out everywhere, and writes an audit event.
// The admin then signs in with their password (reset it with `npm run db:seed` if needed)
// and sets up MFA again.
import "dotenv/config";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../lib/generated/prisma/client";

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) });

async function main() {
  const email = process.argv[2]?.trim().toLowerCase();
  if (!email) throw new Error("Usage: npm run admin:recover -- <admin email>");
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user || user.role !== "ADMIN") throw new Error(`No admin account for ${email}`);

  await prisma.$transaction([
    prisma.user.update({ where: { id: user.id }, data: { mfaEnabledAt: null, mfaSecretEnc: null, mfaLastStep: null, adminPinHash: null } }),
    prisma.mfaRecoveryCode.deleteMany({ where: { userId: user.id } }),
    prisma.rateLimit.deleteMany({ where: { key: { in: [`login:admin:email:${email}`, `login:admin:pin:email:${email}`, `login:admin:pinfail:email:${email}`, `mfa:user:${user.id}`, `mfa-manage:user:${user.id}`] } } }),
    prisma.session.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } }),
    prisma.auditEvent.create({ data: { actorId: null, action: "admin.recovered_by_operator", target: email } }),
  ]);
  console.log(`Recovered ${email}: MFA off, PIN removed, limits cleared, all sessions ended.`);
}

main()
  .catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
