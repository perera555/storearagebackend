import { json, route } from "@/lib/http";
import { GRANT_PRESETS, PLANS, PLAN_TIERS } from "@/lib/plans";

export const GET = route(async () => json({ plans: PLAN_TIERS.map((t) => PLANS[t]), grantPresets: GRANT_PRESETS }));
