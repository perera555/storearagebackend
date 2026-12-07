import { requireUser, requireWorkspace } from "@/lib/auth";
import { HttpError, json, route } from "@/lib/http";
import { paddleApi, paddleEnabled } from "@/lib/paddle";

/** Paddle customer portal: update card, download invoices, cancel. Sessions are short-lived. */
export const POST = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "billing:manage");
  if (!paddleEnabled()) throw new HttpError(503, "Card payments are not enabled yet");
  if (!workspace.billingCustomerId) throw new HttpError(404, "No billing account yet");

  const res = await paddleApi<{ data: { urls: { general: { overview: string } } } }>(
    `/customers/${encodeURIComponent(workspace.billingCustomerId)}/portal-sessions`,
    { method: "POST", body: workspace.subscriptionId ? { subscription_ids: [workspace.subscriptionId] } : {} },
  );
  return json({ url: res.data.urls.general.overview });
});
