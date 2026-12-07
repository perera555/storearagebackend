import { createHmac, timingSafeEqual } from "node:crypto";
import { HttpError } from "./http";
import { ADDON_KEYS, type AddonKey, type AddonQuantities, type PlanTierName } from "./plans";

// Paddle Billing (v2). Paddle is merchant of record: it charges the card, handles tax,
// and tells us about subscription changes through signed webhooks.

const PAID_TIERS = ["STARTER", "GROWTH", "PRO", "BUSINESS"] as const;
type PaidTier = (typeof PAID_TIERS)[number];

export function paddleEnv(): "sandbox" | "production" {
  return process.env.PADDLE_ENV === "production" ? "production" : "sandbox";
}

export function paddleApiBase() {
  return paddleEnv() === "production" ? "https://api.paddle.com" : "https://sandbox-api.paddle.com";
}

/** tier -> Paddle price id (pri_...) from env, e.g. PADDLE_PRICE_PRO */
export function priceIds(): Partial<Record<PaidTier, string>> {
  const out: Partial<Record<PaidTier, string>> = {};
  for (const t of PAID_TIERS) {
    const v = process.env[`PADDLE_PRICE_${t}`];
    if (v) out[t] = v;
  }
  return out;
}

export function tierForPrice(priceId: string | undefined | null): PlanTierName | null {
  if (!priceId) return null;
  const match = Object.entries(priceIds()).find(([, id]) => id === priceId);
  return (match?.[0] as PlanTierName) ?? null;
}

/** add-on -> Paddle price id from env, e.g. PADDLE_PRICE_ADDON_STORAGE */
export function addonPriceIds(): Partial<Record<AddonKey, string>> {
  const out: Partial<Record<AddonKey, string>> = {};
  for (const k of ADDON_KEYS) {
    const v = process.env[`PADDLE_PRICE_ADDON_${k}`];
    if (v) out[k] = v;
  }
  return out;
}

export type SubscriptionItem = { price?: { id?: string } | null; quantity?: number | null };

/** Reads the plan tier and add-on quantities out of a subscription's items. */
export function parseItems(items: SubscriptionItem[] | undefined | null) {
  let tier: PlanTierName | null = null;
  const addons: AddonQuantities = { STORAGE: 0, TRANSFER: 0, BUILD: 0 };
  const addonIds = addonPriceIds();
  for (const item of items ?? []) {
    const id = item.price?.id;
    if (!id) continue;
    const t = tierForPrice(id);
    if (t) {
      tier = t;
      continue;
    }
    const key = (Object.entries(addonIds).find(([, v]) => v === id)?.[0] as AddonKey | undefined) ?? null;
    if (key) addons[key] += Math.max(0, item.quantity ?? 1);
  }
  return { tier, addons };
}

/** Subscription items for a paid plan (or none for FREE) plus add-on quantities. */
export function buildItems(plan: PlanTierName, addons: AddonQuantities) {
  const items: { price_id: string; quantity: number }[] = [];
  const planPrice = plan === "FREE" ? null : priceIds()[plan as PaidTier];
  if (plan !== "FREE" && !planPrice) throw new HttpError(400, "This plan is not available for card payment");
  if (planPrice) items.push({ price_id: planPrice, quantity: 1 });
  const ids = addonPriceIds();
  for (const k of ADDON_KEYS) {
    if (addons[k] > 0) {
      const id = ids[k];
      if (!id) throw new HttpError(400, "This add-on is not available for card payment");
      items.push({ price_id: id, quantity: addons[k] });
    }
  }
  return items;
}

export function paddleEnabled() {
  return Boolean(
    process.env.PADDLE_API_KEY &&
      process.env.PADDLE_CLIENT_TOKEN &&
      process.env.PADDLE_WEBHOOK_SECRET &&
      Object.keys(priceIds()).length > 0,
  );
}

function secret() {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error("JWT_SECRET is not set");
  return s;
}

/** Signs the workspace id we pass through checkout so a webhook can't be pointed at another workspace. */
export function signWorkspace(workspaceId: string) {
  return createHmac("sha256", secret()).update(`paddle:${workspaceId}`).digest("hex");
}

export function verifyWorkspaceSig(workspaceId: unknown, sig: unknown) {
  if (typeof workspaceId !== "string" || typeof sig !== "string") return false;
  const expected = Buffer.from(signWorkspace(workspaceId));
  const given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/**
 * Verifies the Paddle-Signature header: "ts=<unix>;h1=<hex hmac>", where
 * h1 = HMAC-SHA256(webhookSecret, `${ts}:${rawBody}`). Rejects stale timestamps.
 */
export function verifyPaddleSignature(rawBody: string, header: string | null, toleranceSeconds = 300) {
  const webhookSecret = process.env.PADDLE_WEBHOOK_SECRET;
  if (!webhookSecret || !header) return false;

  let ts = "";
  const signatures: string[] = [];
  for (const part of header.split(";")) {
    const [k, v] = part.split("=");
    if (k === "ts") ts = v ?? "";
    if (k === "h1" && v) signatures.push(v);
  }
  if (!ts || signatures.length === 0) return false;
  const age = Math.abs(Date.now() / 1000 - Number(ts));
  if (!Number.isFinite(age) || age > toleranceSeconds) return false;

  const expected = createHmac("sha256", webhookSecret).update(`${ts}:${rawBody}`).digest("hex");
  const e = Buffer.from(expected);
  return signatures.some((s) => {
    const g = Buffer.from(s);
    return g.length === e.length && timingSafeEqual(g, e);
  });
}

export async function paddleApi<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${paddleApiBase()}${path}`, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${process.env.PADDLE_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error("Paddle API error", res.status, data?.error?.code);
    throw new HttpError(502, data?.error?.detail ?? "Payment provider request failed");
  }
  return data as T;
}
