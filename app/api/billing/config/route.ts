import { requireUser, requireWorkspace } from "@/lib/auth";
import { json, route } from "@/lib/http";
import { addonPriceIds, paddleEnabled, paddleEnv, priceIds, signWorkspace } from "@/lib/paddle";

/** What the customer app needs to open Paddle checkout. The client token is publishable. */
export const GET = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "billing:read");

  if (!paddleEnabled()) return json({ enabled: false });
  return json({
    enabled: true,
    environment: paddleEnv(),
    clientToken: process.env.PADDLE_CLIENT_TOKEN,
    prices: priceIds(),
    addonPrices: addonPriceIds(),
    email: user.email,
    customData: { workspaceId: workspace.id, sig: signWorkspace(workspace.id) },
    hasSubscription: Boolean(workspace.subscriptionId && workspace.subscriptionStatus !== "canceled"),
  });
});
