import { prisma } from "@/lib/db";
import { json } from "@/lib/http";
import { audit } from "@/lib/audit";
import { parseItems, type SubscriptionItem, verifyPaddleSignature, verifyWorkspaceSig } from "@/lib/paddle";
import { Prisma } from "@/lib/generated/prisma/client";

type SubscriptionData = {
  id: string;
  status: "active" | "canceled" | "past_due" | "paused" | "trialing";
  customer_id: string;
  items?: SubscriptionItem[];
  custom_data?: { workspaceId?: string; sig?: string } | null;
  current_billing_period?: { ends_at?: string } | null;
  scheduled_change?: { action?: string; effective_at?: string } | null;
};

type PaddleEvent = { event_id: string; event_type: string; occurred_at: string; data: unknown };

/** Paddle webhook: the only place a paid plan is switched on or off. */
export async function POST(request: Request) {
  const raw = await request.text(); // raw body is required for signature verification
  if (!verifyPaddleSignature(raw, request.headers.get("paddle-signature"))) {
    return json({ error: "Invalid signature" }, 401);
  }

  let event: PaddleEvent;
  try {
    event = JSON.parse(raw);
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  if (!event.event_id || !event.event_type) return json({ error: "Invalid event" }, 400);

  // Idempotency: Paddle retries deliveries; process each event once.
  try {
    await prisma.billingEvent.create({ data: { id: event.event_id, type: event.event_type } });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return json({ ok: true, duplicate: true });
    throw e;
  }

  try {
    if (event.event_type.startsWith("subscription.")) await handleSubscription(event, event.data as SubscriptionData);
  } catch (e) {
    // Let Paddle retry: forget the event so the retry is processed.
    await prisma.billingEvent.delete({ where: { id: event.event_id } }).catch(() => {});
    console.error("Paddle webhook failed", event.event_type, e);
    return json({ error: "Processing failed" }, 500);
  }
  return json({ ok: true });
}

async function handleSubscription(event: PaddleEvent, sub: SubscriptionData) {
  const occurredAt = new Date(event.occurred_at);

  // Find the workspace: signed custom data from checkout, or an existing subscription link.
  let workspace = null;
  const cd = sub.custom_data;
  if (cd?.workspaceId && verifyWorkspaceSig(cd.workspaceId, cd.sig)) {
    workspace = await prisma.workspace.findUnique({ where: { id: cd.workspaceId } });
  }
  workspace ??= await prisma.workspace.findFirst({ where: { subscriptionId: sub.id } });
  if (!workspace) {
    console.warn("Paddle subscription without a matching workspace", sub.id);
    return;
  }

  // Ignore events older than what we already applied (Paddle may deliver out of order).
  if (workspace.billingUpdatedAt && occurredAt < workspace.billingUpdatedAt) return;

  const { tier, addons } = parseItems(sub.items);
  const keepsAccess = sub.status === "active" || sub.status === "trialing" || sub.status === "past_due";
  const plan = keepsAccess && tier ? tier : "FREE";
  const paid = keepsAccess ? addons : { STORAGE: 0, TRANSFER: 0, BUILD: 0 };

  await prisma.workspace.update({
    where: { id: workspace.id },
    data: {
      plan,
      addonStorageQty: paid.STORAGE,
      addonTransferQty: paid.TRANSFER,
      addonBuildQty: paid.BUILD,
      billingCustomerId: sub.customer_id,
      subscriptionId: sub.id,
      subscriptionStatus: sub.status,
      currentPeriodEnd: sub.current_billing_period?.ends_at ? new Date(sub.current_billing_period.ends_at) : null,
      cancelAtPeriodEnd: sub.scheduled_change?.action === "cancel",
      billingUpdatedAt: occurredAt,
    },
  });
  await audit({
    workspaceId: workspace.id,
    action: `billing.${event.event_type}`,
    target: plan,
    metadata: { subscriptionId: sub.id, status: sub.status, addons: paid },
  });
}
