import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { HttpError, json, route } from "@/lib/http";
import { audit } from "@/lib/audit";

export const POST = route(async (request: Request, ctx: RouteContext<"/api/admin/grants/[id]/revoke">) => {
  const admin = await requireAdmin(request);
  const { id } = await ctx.params;

  const grant = await prisma.capacityGrant.findUnique({ where: { id }, include: { workspace: { include: { owner: true } } } });
  if (!grant) throw new HttpError(404, "Grant not found");
  if (grant.revokedAt) throw new HttpError(400, "Grant is already revoked");

  await prisma.capacityGrant.update({ where: { id }, data: { revokedAt: new Date(), revokedById: admin.id } });
  await audit({ actorId: admin.id, workspaceId: grant.workspaceId, action: "admin.grant.revoked", target: grant.workspace.owner.email, metadata: { label: grant.label } });
  return json({ ok: true });
});
