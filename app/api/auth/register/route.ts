import { z } from "zod";
import { prisma } from "@/lib/db";
import { hashPassword, publicUser, signToken } from "@/lib/auth";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit, slugify } from "@/lib/audit";

const Body = z.object({
  name: z.string().trim().min(2).max(80),
  email: z.string().trim().toLowerCase().email().max(160),
  password: z.string().min(8).max(128),
});

export const POST = route(async (request: Request) => {
  const body = Body.parse(await readJson(request));

  const exists = await prisma.user.findUnique({ where: { email: body.email } });
  if (exists) throw new HttpError(409, "An account with this email already exists");

  const passwordHash = await hashPassword(body.password);
  const baseSlug = slugify(body.name);

  const user = await prisma.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: { name: body.name, email: body.email, passwordHash },
    });
    const workspace = await tx.workspace.create({
      data: {
        name: `${body.name}'s workspace`,
        slug: `${baseSlug}-${created.id.slice(-6)}`,
        ownerId: created.id,
      },
    });
    await tx.membership.create({ data: { workspaceId: workspace.id, userId: created.id, role: "OWNER" } });
    return created;
  });

  await audit({ actorId: user.id, action: "user.registered", target: user.email });
  const token = await signToken(user.id, "user");
  return json({ token, user: publicUser(user) }, 201);
});
