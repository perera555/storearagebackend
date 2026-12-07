import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { isGrantActive } from "@/lib/entitlements";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";

const Body = z.object({
  userId: z.string().min(1),
  label: z.string().trim().min(2).max(30).toUpperCase(),
  storageGb: z.number().int().min(1).max(1_000_000),
  transferGb: z.number().int().min(1).max(1_000_000),
  projectLimit: z.number().int().min(1).max(100_000),
  buildMinutes: z.number().int().min(0).max(10_000_000),
  reason: z.string().trim().min(3).max(300),
  expiresAt: z.coerce.date().optional().nullable(),
});

export const GET = route(async (request: Request) => {
  await requireAdmin(request);
  const grants = await prisma.capacityGrant.findMany({
    orderBy: { createdAt: "desc" },
    take: 200,
    include: {
      workspace: { select: { name: true, owner: { select: { id: true, name: true, email: true } } } },
      grantedBy: { select: { name: true } },
      revokedBy: { select: { name: true } },
    },
  });
  return json({ grants: grants.map((g) => ({ ...g, active: isGrantActive(g) })) });
});

/** Give a specific person free capacity. Replaces any grant they currently have. */
export const POST = route(async (request: Request) => {
  const admin = await requireAdmin(request);
  const body = Body.parse(await readJson(request));
  if (body.expiresAt && body.expiresAt <= new Date()) throw new HttpError(400, "Expiry date must be in the future");

  const workspace = await prisma.workspace.findFirst({
    where: { ownerId: body.userId },
    orderBy: { createdAt: "asc" },
    include: { owner: { select: { email: true } } },
  });
  if (!workspace) throw new HttpError(404, "User or workspace not found");

  const grant = await prisma.$transaction(async (tx) => {
    // Only one active grant per workspace: close any open one first.
    await tx.capacityGrant.updateMany({
      where: { workspaceId: workspace.id, revokedAt: null },
      data: { revokedAt: new Date(), revokedById: admin.id },
    });
    return tx.capacityGrant.create({
      data: {
        workspaceId: workspace.id,
        label: body.label,
        storageGb: body.storageGb,
        transferGb: body.transferGb,
        projectLimit: body.projectLimit,
        buildMinutes: body.buildMinutes,
        reason: body.reason,
        expiresAt: body.expiresAt ?? null,
        grantedById: admin.id,
      },
    });
  });

  await audit({
    actorId: admin.id,
    workspaceId: workspace.id,
    action: "admin.grant.created",
    target: workspace.owner.email,
    metadata: { label: grant.label, storageGb: grant.storageGb, transferGb: grant.transferGb, projectLimit: grant.projectLimit, buildMinutes: grant.buildMinutes, expiresAt: grant.expiresAt?.toISOString() ?? null },
  });
  return json({ grant }, 201);
});
