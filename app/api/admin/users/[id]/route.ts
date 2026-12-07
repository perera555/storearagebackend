import { z } from "zod";
import { prisma } from "@/lib/db";
import { publicUser, requireAdmin, revokeSessions } from "@/lib/auth";
import { isGrantActive, workspaceSummary } from "@/lib/entitlements";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { MAX_ADDON_QTY, PLAN_TIERS } from "@/lib/plans";

export const GET = route(async (request: Request, ctx: RouteContext<"/api/admin/users/[id]">) => {
  await requireAdmin(request);
  const { id } = await ctx.params;

  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) throw new HttpError(404, "User not found");

  const workspace = await prisma.workspace.findFirst({ where: { ownerId: id }, orderBy: { createdAt: "asc" } });
  const [summary, projects, grants, events] = workspace
    ? await Promise.all([
        workspaceSummary(workspace),
        prisma.project.findMany({ where: { workspaceId: workspace.id }, orderBy: { createdAt: "desc" } }),
        prisma.capacityGrant.findMany({
          where: { workspaceId: workspace.id },
          orderBy: { createdAt: "desc" },
          include: { grantedBy: { select: { name: true, email: true } }, revokedBy: { select: { name: true } } },
        }),
        prisma.auditEvent.findMany({
          where: { OR: [{ workspaceId: workspace.id }, { actorId: id }] },
          orderBy: { createdAt: "desc" },
          take: 25,
          include: { actor: { select: { name: true, email: true } } },
        }),
      ])
    : [null, [], [], []];

  return json({
    user: { ...publicUser(user), lastLoginAt: user.lastLoginAt },
    summary,
    projects,
    grants: grants.map((g) => ({ ...g, active: isGrantActive(g) })),
    events,
  });
});

const Patch = z.object({
  status: z.enum(["ACTIVE", "SUSPENDED"]).optional(),
  role: z.enum(["USER", "ADMIN"]).optional(),
  plan: z.enum(PLAN_TIERS).optional(),
  addons: z
    .object({
      STORAGE: z.number().int().min(0).max(MAX_ADDON_QTY),
      TRANSFER: z.number().int().min(0).max(MAX_ADDON_QTY),
      BUILD: z.number().int().min(0).max(MAX_ADDON_QTY),
    })
    .optional(),
});

export const PATCH = route(async (request: Request, ctx: RouteContext<"/api/admin/users/[id]">) => {
  const admin = await requireAdmin(request);
  const { id } = await ctx.params;
  const body = Patch.parse(await readJson(request));

  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) throw new HttpError(404, "User not found");
  if (id === admin.id && (body.status === "SUSPENDED" || body.role === "USER")) {
    throw new HttpError(400, "You cannot suspend or demote your own admin account");
  }

  if (body.status || body.role) {
    await prisma.user.update({ where: { id }, data: { status: body.status, role: body.role } });
    // A suspension ends every session immediately (not only on the next request).
    if (body.status === "SUSPENDED") await revokeSessions(id);
  }
  let workspaceId: string | null = null;
  if (body.plan || body.addons) {
    const ws = await prisma.workspace.findFirst({ where: { ownerId: id }, orderBy: { createdAt: "asc" } });
    if (!ws) throw new HttpError(404, "User has no workspace");
    workspaceId = ws.id;
    await prisma.workspace.update({
      where: { id: ws.id },
      data: {
        plan: body.plan,
        ...(body.addons && {
          addonStorageQty: body.addons.STORAGE,
          addonTransferQty: body.addons.TRANSFER,
          addonBuildQty: body.addons.BUILD,
        }),
      },
    });
  }

  await audit({ actorId: admin.id, workspaceId, action: "admin.user.updated", target: user.email, metadata: body });
  return json({ ok: true });
});
