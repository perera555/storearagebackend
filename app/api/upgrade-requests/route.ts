import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireUser, requireWorkspace, requireVerifiedEmail } from "@/lib/auth";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { PLAN_TIERS } from "@/lib/plans";

const Body = z.object({
  requestedPlan: z.enum(PLAN_TIERS),
  message: z.string().trim().max(500).optional(),
});

export const GET = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "billing:read");
  const requests = await prisma.upgradeRequest.findMany({
    where: { workspaceId: workspace.id },
    orderBy: { createdAt: "desc" },
    take: 20,
  });
  return json({ requests });
});

// Until a payment provider is connected, plan changes go through admin approval.
export const POST = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "billing:manage");
  requireVerifiedEmail(user);
  const body = Body.parse(await readJson(request));

  if (body.requestedPlan === workspace.plan) throw new HttpError(400, "You are already on this plan");
  const pending = await prisma.upgradeRequest.findFirst({ where: { workspaceId: workspace.id, status: "PENDING" } });
  if (pending) throw new HttpError(409, "You already have a pending plan request");

  const created = await prisma.upgradeRequest.create({
    data: { workspaceId: workspace.id, requestedById: user.id, requestedPlan: body.requestedPlan, message: body.message },
  });
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "plan.requested", target: body.requestedPlan });
  return json({ request: created }, 201);
});
