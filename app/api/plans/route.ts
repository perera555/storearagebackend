import { json, route } from "@/lib/http";
import { ADDON_KEYS, ADDONS, GRANT_PRESETS, PLANS, PLAN_TIERS } from "@/lib/plans";

export const GET = route(async () => json({ plans: PLAN_TIERS.map((t) => PLANS[t]), addons: ADDON_KEYS.map((k) => ADDONS[k]), grantPresets: GRANT_PRESETS }));
