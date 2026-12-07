import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireUser, requireWorkspace, requireVerifiedEmail } from "@/lib/auth";
import { addonsOf } from "@/lib/entitlements";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { ADDON_KEYS, MAX_ADDON_QTY, type PlanTierName } from "@/lib/plans";
import { addonPriceIds, buildItems, paddleApi, paddleEnabled } from "@/lib/paddle";

const Body = z.object({
  key: z.enum(ADDON_KEYS),
  qty: z.number().int().min(1).max(MAX_ADDON_QTY),
  message: z.string().trim().max(500).optional(),
});

/**
 * "Buy more": add `qty` blocks of an add-on on top of the customer's plan.
 * - Card payments on + active subscription: the subscription is updated (prorated);
 *   the webhook then applies the new quantities.
 * - Card payments on, no subscription: returns checkout items for Paddle.js.
 * - Card payments off (or no price for this add-on): creates a request for an admin to approve.
 */
export const POST = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "billing:manage");
  requireVerifiedEmail(user);
  const { key, qty, message } = Body.parse(await readJson(request));

  const next = addonsOf(workspace);
  next[key] += qty;
  if (next[key] > MAX_ADDON_QTY) throw new HttpError(400, `You can have at most ${MAX_ADDON_QTY} of this add-on`);

  // Card payment needs Paddle plus a price for this add-on; otherwise fall back to a request.
  if (paddleEnabled() && addonPriceIds()[key]) {
    const items = buildItems(workspace.plan as PlanTierName, next);
    const active = workspace.subscriptionId && workspace.subscriptionStatus !== "canceled";
    if (!active) {
      return json({ mode: "checkout", items: items.map((i) => ({ priceId: i.price_id, quantity: i.quantity })) });
    }
    await paddleApi(`/subscriptions/${encodeURIComponent(workspace.subscriptionId!)}`, {
      method: "PATCH",
      body: { items, proration_billing_mode: "prorated_immediately" },
    });
    await audit({ actorId: user.id, workspaceId: workspace.id, action: "billing.addon_change_requested", target: key, metadata: { qty } });
    return json({ mode: "updated" });
  }

  const pending = await prisma.upgradeRequest.findFirst({ where: { workspaceId: workspace.id, status: "PENDING" } });
  if (pending) throw new HttpError(409, "You already have a pending request");
  const created = await prisma.upgradeRequest.create({
    data: { workspaceId: workspace.id, requestedById: user.id, addonKey: key, addonQty: qty, message },
  });
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "addon.requested", target: key, metadata: { qty } });
  return json({ mode: "requested", request: created }, 201);
});
