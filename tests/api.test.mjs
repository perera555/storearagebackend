// Accounts, workspaces, projects, plans, free grants, add-ons and admin endpoints.
import { call, check, env, finish, rnd, verifyEmail } from "./lib.mjs";

const adminEmail = env("ADMIN_EMAIL");
const adminPassword = env("ADMIN_PASSWORD");
const ADDON_STORAGE_PRICE = env("PADDLE_PRICE_ADDON_STORAGE");

const h = await call("/api/health"); check("health", h.status === 200, JSON.stringify(h.data));
const plans = await call("/api/plans"); check("plans", plans.data.plans?.length === 5);

const a = await call("/api/auth/register", { method: "POST", body: { name: "Alice Test", email: `alice-${rnd}@test.dev`, password: "password123" } });
check("register alice", a.status === 201);
const b = await call("/api/auth/register", { method: "POST", body: { name: "Bob Test", email: `bob-${rnd}@test.dev`, password: "password123" } });
const ta = a.data.token, tb = b.data.token;
await verifyEmail(`alice-${rnd}@test.dev`);
await verifyEmail(`bob-${rnd}@test.dev`);
check("duplicate email rejected", (await call("/api/auth/register", { method: "POST", body: { name: "X Y", email: `alice-${rnd}@test.dev`, password: "password123" } })).status === 409);
check("bad password rejected", (await call("/api/auth/login", { method: "POST", body: { email: `alice-${rnd}@test.dev`, password: "nope" } })).status === 401);
check("user cannot log into admin", (await call("/api/auth/login", { method: "POST", body: { email: `alice-${rnd}@test.dev`, password: "password123", audience: "admin" } })).status === 401);
check("no token -> 401", (await call("/api/workspace")).status === 401);

let ws = await call("/api/workspace", { token: ta });
check("free plan beats Vercel Hobby (250 projects, 15 GB, 150 GB)", ws.data.entitlements?.projectLimit === 250 && ws.data.entitlements?.storageGb === 15 && ws.data.entitlements?.transferGb === 150);
check("summary lists 3 add-ons", ws.data.addons?.length === 3 && ws.data.addons.every((a) => a.qty === 0));

for (let i = 1; i <= 3; i++) check(`create project ${i}`, (await call("/api/projects", { method: "POST", token: ta, body: { name: `site ${i}` } })).status === 201);

const bobProjects = await call("/api/projects", { token: tb });
check("bob sees 0 projects (isolation)", bobProjects.data.projects?.length === 0);
const aliceProj = (await call("/api/projects", { token: ta })).data.projects[0];
check("bob cannot delete alice project", (await call(`/api/projects/${aliceProj.id}`, { method: "DELETE", token: tb })).status === 404);
check("user token rejected on admin API", (await call("/api/admin/stats", { token: ta })).status === 401);

const adm = await call("/api/auth/login", { method: "POST", body: { email: adminEmail, password: adminPassword, audience: "admin" } });
check("admin login", adm.status === 200);
const T = adm.data.token;
const users = await call(`/api/admin/users?q=alice-${rnd}`, { token: T });
const aliceId = users.data.users?.[0]?.id;
check("admin finds alice", Boolean(aliceId));

const g = await call("/api/admin/grants", { method: "POST", token: T, body: { userId: aliceId, label: "FULL", storageGb: 5120, transferGb: 16384, projectLimit: 5000, buildMinutes: 50000, reason: "pilot customer" } });
check("grant full free capacity", g.status === 201, g.data.error ?? "");
ws = await call("/api/workspace", { token: ta });
check("alice now has 5000 projects free", ws.data.entitlements?.projectLimit === 5000 && ws.data.entitlements?.complimentary === true);
check("alice still on FREE plan (no charge)", ws.data.workspace?.plan === "FREE");
check("4th project allowed", (await call("/api/projects", { method: "POST", token: ta, body: { name: "site 4" } })).status === 201);
const wsBob = await call("/api/workspace", { token: tb });
check("bob unaffected by alice grant", wsBob.data.entitlements?.projectLimit === 250 && !wsBob.data.grant);

check("revoke grant", (await call(`/api/admin/grants/${g.data.grant.id}/revoke`, { method: "POST", token: T })).status === 200);
ws = await call("/api/workspace", { token: ta });
check("after revoke back to plan limits", ws.data.entitlements?.projectLimit === 250 && !ws.data.grant);

// Buy more: add-on request (no Paddle add-on price locally) -> admin approves -> capacity added.
const co = await call("/api/billing/addons", { method: "POST", token: tb, body: { key: "STORAGE", qty: 2 } });
check("card add-on returns checkout items", co.status === 200 && co.data.mode === "checkout" && co.data.items?.[0]?.priceId === ADDON_STORAGE_PRICE && co.data.items[0].quantity === 2, JSON.stringify(co.data));
const ad = await call("/api/billing/addons", { method: "POST", token: tb, body: { key: "BUILD", qty: 2 } });
check("bob buys +2 build add-ons (request, no card price)", ad.status === 201 && ad.data.mode === "requested", JSON.stringify(ad.data));
check("add-on qty over max rejected", (await call("/api/billing/addons", { method: "POST", token: tb, body: { key: "BUILD", qty: 99 } })).status === 400);
check("second pending request blocked", (await call("/api/billing/addons", { method: "POST", token: tb, body: { key: "BUILD", qty: 1 } })).status === 409);
const adminReqs = await call("/api/admin/requests", { token: T });
check("admin sees add-on request", adminReqs.data.requests?.some((r) => r.id === ad.data.request.id && r.addonKey === "BUILD" && r.addonQty === 2));
check("admin approves add-on", (await call(`/api/admin/requests/${ad.data.request.id}`, { method: "POST", token: T, body: { decision: "APPROVED" } })).status === 200);
let wsB = await call("/api/workspace", { token: tb });
check("bob build 1000 + 2000 = 3000 min", wsB.data.entitlements?.buildMinutes === 3000, String(wsB.data.entitlements?.buildMinutes));
check("bob still on FREE plan", wsB.data.workspace?.plan === "FREE");

const req = await call("/api/upgrade-requests", { method: "POST", token: tb, body: { requestedPlan: "PRO", message: "pay by bank" } });
check("bob requests PRO", req.status === 201);
check("duplicate pending request blocked", (await call("/api/upgrade-requests", { method: "POST", token: tb, body: { requestedPlan: "GROWTH" } })).status === 409);
check("admin approves", (await call(`/api/admin/requests/${req.data.request.id}`, { method: "POST", token: T, body: { decision: "APPROVED" } })).status === 200);
const wsBob2 = await call("/api/workspace", { token: tb });
check("bob now on PRO (1000 projects)", wsBob2.data.workspace?.plan === "PRO" && wsBob2.data.entitlements?.projectLimit === 1000);
check("add-ons kept on PRO (8000 + 2000 min)", wsBob2.data.entitlements?.buildMinutes === 10000, String(wsBob2.data.entitlements?.buildMinutes));

const stats = await call("/api/admin/stats", { token: T });
check("stats MRR counts PRO", stats.data.estimatedMrrUsd >= 39, `$${stats.data.estimatedMrrUsd}`);

const bobId = (await call(`/api/admin/users?q=bob-${rnd}`, { token: T })).data.users[0].id;
check("admin sets add-ons", (await call(`/api/admin/users/${bobId}`, { method: "PATCH", token: T, body: { addons: { STORAGE: 0, TRANSFER: 1, BUILD: 0 } } })).status === 200);
wsB = await call("/api/workspace", { token: tb });
check("add-ons applied by admin", wsB.data.entitlements?.buildMinutes === 8000 && wsB.data.entitlements?.transferGb === 3072 + 500);
check("suspend bob", (await call(`/api/admin/users/${bobId}`, { method: "PATCH", token: T, body: { status: "SUSPENDED" } })).status === 200);
check("suspended token blocked immediately (sessions revoked)", (await call("/api/workspace", { token: tb })).status === 401);
const me = (await call("/api/auth/me?audience=admin", { token: T })).data.user;
check("admin cannot suspend self", (await call(`/api/admin/users/${me.id}`, { method: "PATCH", token: T, body: { status: "SUSPENDED" } })).status === 400);
const audit = await call("/api/admin/audit", { token: T });
check("audit has grant events", audit.data.events?.some((e) => e.action === "admin.grant.created"));

finish();
