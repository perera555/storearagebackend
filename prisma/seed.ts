// Creates (or promotes) the first administrator account.
// Usage: set ADMIN_EMAIL, ADMIN_PASSWORD (and optionally ADMIN_NAME) then `npm run db:seed`.
import "dotenv/config";
import bcrypt from "bcryptjs";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../lib/generated/prisma/client";

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) });

async function main() {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  const name = process.env.ADMIN_NAME?.trim() || "Platform Admin";
  if (!email || !password || password.length < 10) {
    throw new Error("Set ADMIN_EMAIL and ADMIN_PASSWORD (min 10 characters) before seeding.");
  }

  const passwordHash = await bcrypt.hash(password, 12);
  // Optional sign-in PIN for this admin (4-12 digits), stored only as a bcrypt hash.
  const pin = process.env.ADMIN_PIN?.trim();
  if (pin && !/^\d{4,12}$/.test(pin)) throw new Error("ADMIN_PIN must be 4 to 12 digits.");
  const adminPinHash = pin ? await bcrypt.hash(pin, 12) : undefined;
  const user = await prisma.user.upsert({
    where: { email },
    update: { role: "ADMIN", status: "ACTIVE", passwordHash, adminPinHash },
    create: { email, name, passwordHash, role: "ADMIN", adminPinHash, emailVerifiedAt: new Date() },
  });

  const hasWorkspace = await prisma.workspace.findFirst({ where: { ownerId: user.id } });
  if (!hasWorkspace) {
    const ws = await prisma.workspace.create({
      data: { name: `${name}'s workspace`, slug: `admin-${user.id.slice(-6)}`, ownerId: user.id },
    });
    await prisma.membership.create({ data: { workspaceId: ws.id, userId: user.id, role: "OWNER" } });
  }
  console.log(`Admin ready: ${email}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
