import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";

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
    if (decision === "APPROVED") {
      await tx.workspace.update({ where: { id: req.workspaceId }, data: { plan: req.requestedPlan } });
    }
  });

  await audit({ actorId: admin.id, workspaceId: req.workspaceId, action: `admin.plan.${decision.toLowerCase()}`, target: req.requestedPlan });
  return json({ ok: true });
});
