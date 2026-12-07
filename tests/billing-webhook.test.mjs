// Paddle webhook handling with locally signed events: signature, replay, ordering, plan changes, add-ons, cancel.
import { createHmac } from "node:crypto";
import { BASE, call, check, env, finish, rnd } from "./lib.mjs";

const SECRET = env("PADDLE_WEBHOOK_SECRET");
const PRICE = {
  STARTER: env("PADDLE_PRICE_STARTER"),
  GROWTH: env("PADDLE_PRICE_GROWTH"),
  PRO: env("PADDLE_PRICE_PRO"),
  BUSINESS: env("PADDLE_PRICE_BUSINESS"),
};
const ADDON = { STORAGE: env("PADDLE_PRICE_ADDON_STORAGE"), TRANSFER: env("PADDLE_PRICE_ADDON_TRANSFER") };

const hook = async (evt, { secret = SECRET, ts = Math.floor(Date.now() / 1000), tamper = false } = {}) => {
  const raw = JSON.stringify(evt);
  const h1 = createHmac("sha256", secret).update(`${ts}:${raw}`).digest("hex");
  const r = await fetch(BASE + "/api/billing/paddle/webhook", { method: "POST", headers: { "Content-Type": "application/json", "Paddle-Signature": `ts=${ts};h1=${h1}` }, body: tamper ? raw.replace(`"${PRICE.PRO}"`, `"${PRICE.BUSINESS}"`) : raw });
  return r.status;
};
const tok = (await call("/api/auth/register", { method: "POST", body: { name: "Fay Pay", email: `fay-${rnd}@test.dev`, password: "password123" } })).data.token;
const cfg = (await call("/api/billing/config", { token: tok })).data;
check("billing config enabled", cfg.enabled === true && cfg.prices?.PRO === PRICE.PRO && cfg.customData?.sig);

const sub = (status, price, extra = {}) => ({
  id: "sub_" + rnd, status, customer_id: "ctm_" + rnd, items: [{ price: { id: price } }],
  custom_data: cfg.customData, current_billing_period: { ends_at: "2027-01-07T00:00:00Z" }, scheduled_change: null, ...extra,
});
let n = 0;
const evt = (type, data, t = Date.now()) => ({ event_id: `evt_${rnd}_${++n}`, event_type: type, occurred_at: new Date(t).toISOString(), data });
const plan = async () => (await call("/api/workspace", { token: tok })).data.workspace;

check("bad signature rejected", (await hook(evt("subscription.created", sub("active", PRICE.PRO)), { secret: "wrong" })) === 401);
check("tampered body rejected", (await hook(evt("subscription.created", sub("active", PRICE.PRO)), { tamper: true })) === 401);
check("stale timestamp rejected", (await hook(evt("subscription.created", sub("active", PRICE.PRO)), { ts: Math.floor(Date.now() / 1000) - 3600 })) === 401);

const created = evt("subscription.created", sub("active", PRICE.PRO));
check("subscription.created accepted", (await hook(created)) === 200);
let w = await plan();
check("plan is PRO after payment", w.plan === "PRO" && w.subscription?.status === "active", w.plan);
check("duplicate event ignored", (await hook(created)) === 200);

const forged = evt("subscription.created", sub("active", PRICE.BUSINESS, { id: "sub_forged", custom_data: { workspaceId: cfg.customData.workspaceId, sig: "deadbeef" } }));
await hook(forged);
check("forged custom_data does not change plan", (await plan()).plan === "PRO");

await hook(evt("subscription.updated", sub("active", PRICE.BUSINESS)));
check("upgrade to BUSINESS via webhook", (await plan()).plan === "BUSINESS");

await hook(evt("subscription.updated", sub("active", PRICE.GROWTH), Date.now() - 60_000));
check("older out-of-order event ignored", (await plan()).plan === "BUSINESS");

await hook(evt("subscription.updated", sub("active", PRICE.BUSINESS, { scheduled_change: { action: "cancel", effective_at: "2027-01-07T00:00:00Z" } })));
w = await plan();
check("scheduled cancel keeps plan until period end", w.plan === "BUSINESS" && w.subscription?.cancelAtPeriodEnd === true);

await hook(evt("subscription.past_due", sub("past_due", PRICE.BUSINESS)));
check("past_due keeps access (grace)", (await plan()).plan === "BUSINESS");

const ent = async () => (await call("/api/workspace", { token: tok })).data.entitlements;
await hook(evt("subscription.updated", sub("active", PRICE.BUSINESS, {
  items: [{ price: { id: PRICE.BUSINESS }, quantity: 1 }, { price: { id: ADDON.STORAGE }, quantity: 3 }, { price: { id: ADDON.TRANSFER }, quantity: 1 }],
})));
let e = await ent();
check("add-on items applied (2560 + 300 GB, 8192 + 500 GB)", e.storageGb === 2860 && e.transferGb === 8692, `${e.storageGb}/${e.transferGb}`);
check("add-on price in billing config", (await call("/api/billing/config", { token: tok })).data.addonPrices?.STORAGE === ADDON.STORAGE);

await hook(evt("subscription.canceled", sub("canceled", PRICE.BUSINESS, { current_billing_period: null })));
check("canceled -> FREE", (await plan()).plan === "FREE");
e = await ent();
check("canceled clears add-ons", e.storageGb === 15 && e.transferGb === 150, `${e.storageGb}/${e.transferGb}`);

finish();
