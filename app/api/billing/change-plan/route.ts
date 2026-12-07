import { z } from "zod";
import { requireUser, requireWorkspace, requireVerifiedEmail } from "@/lib/auth";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { buildItems, paddleApi, paddleEnabled } from "@/lib/paddle";
import { addonsOf } from "@/lib/entitlements";

const Body = z.object({ plan: z.enum(["STARTER", "GROWTH", "PRO", "BUSINESS"]) });

/**
 * Switch an existing subscription to another paid plan (prorated by Paddle).
 * The plan itself changes only when Paddle's webhook confirms it.
 */
export const POST = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "billing:manage");
  requireVerifiedEmail(user);
  const { plan } = Body.parse(await readJson(request));

  if (!paddleEnabled()) throw new HttpError(503, "Card payments are not enabled yet");
  if (!workspace.subscriptionId || workspace.subscriptionStatus === "canceled") {
    throw new HttpError(400, "No active subscription. Use checkout to subscribe.");
  }
  if (plan === workspace.plan) throw new HttpError(400, "You are already on this plan");

  await paddleApi(`/subscriptions/${encodeURIComponent(workspace.subscriptionId)}`, {
    method: "PATCH",
    // Keep the customer's add-ons on the subscription when switching plan.
    body: { items: buildItems(plan, addonsOf(workspace)), proration_billing_mode: "prorated_immediately" },
  });
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "billing.plan_change_requested", target: plan });
  return json({ ok: true });
});
