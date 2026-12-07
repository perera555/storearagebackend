import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { ADDON_FIELD, ADDON_KEYS, MAX_ADDON_QTY, type AddonKey } from "@/lib/plans";

const Body = z.object({ decision: z.enum(["APPROVED", "REJECTED"]) });

export const POST = route(async (request: Request, ctx: RouteContext<"/api/admin/requests/[id]">) => {
  const admin = await requireAdmin(request);
  const { id } = await ctx.params;
  const { decision } = Body.parse(await readJson(request));

  const req = await prisma.upgradeRequest.findUnique({ where: { id } });
  if (!req) throw new HttpError(404, "Request not found");
  if (req.status !== "PENDING") throw new HttpError(400, "Request was already decided");

  await prisma.$transaction(async (tx) => {
    await tx.upgradeRequest.update({
      where: { id },
      data: { status: decision, decidedById: admin.id, decidedAt: new Date() },
    });
    if (decision !== "APPROVED") return;
    if (req.addonKey && (ADDON_KEYS as readonly string[]).includes(req.addonKey) && req.addonQty) {
      const field = ADDON_FIELD[req.addonKey as AddonKey];
      const ws = await tx.workspace.findUniqueOrThrow({ where: { id: req.workspaceId } });
      const qty = Math.min(MAX_ADDON_QTY, ws[field] + req.addonQty);
      await tx.workspace.update({ where: { id: req.workspaceId }, data: { [field]: qty } });
    } else if (req.requestedPlan) {
      await tx.workspace.update({ where: { id: req.workspaceId }, data: { plan: req.requestedPlan } });
    }
  });

  await audit({
    actorId: admin.id,
    workspaceId: req.workspaceId,
    action: `admin.${req.addonKey ? "addon" : "plan"}.${decision.toLowerCase()}`,
    target: req.addonKey ? `${req.addonKey} x${req.addonQty}` : req.requestedPlan,
  });
  return json({ ok: true });
});
