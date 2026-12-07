// Illustrative plan catalogue from the STORLYTIC blueprint.
// Prices and quotas are placeholders until provider costs are modelled.

export const PLAN_TIERS = ["FREE", "STARTER", "GROWTH", "PRO", "BUSINESS"] as const;
export type PlanTierName = (typeof PLAN_TIERS)[number];

export type Quotas = {
  storageGb: number;
  transferGb: number;
  projectLimit: number;
  buildMinutes: number;
};

export type PlanDefinition = Quotas & {
  tier: PlanTierName;
  name: string;
  priceUsd: number;
  bestFor: string;
};

export const PLANS: Record<PlanTierName, PlanDefinition> = {
  // Generous free tier to attract users; revenue comes from the paid tiers below.
  FREE: { tier: "FREE", name: "Free", priceUsd: 0, storageGb: 10, transferGb: 100, projectLimit: 3, buildMinutes: 500, bestFor: "Learning, testing and personal sites" },
  STARTER: { tier: "STARTER", name: "Starter", priceUsd: 5, storageGb: 25, transferGb: 100, projectLimit: 3, buildMinutes: 300, bestFor: "Personal sites" },
  GROWTH: { tier: "GROWTH", name: "Growth", priceUsd: 15, storageGb: 100, transferGb: 500, projectLimit: 10, buildMinutes: 1000, bestFor: "Freelancers" },
  PRO: { tier: "PRO", name: "Pro", priceUsd: 39, storageGb: 500, transferGb: 2048, projectLimit: 25, buildMinutes: 3000, bestFor: "Agencies and growing apps" },
  BUSINESS: { tier: "BUSINESS", name: "Business", priceUsd: 99, storageGb: 2048, transferGb: 5120, projectLimit: 100, buildMinutes: 6000, bestFor: "Small businesses" },
};

// Presets an admin can pick when granting free capacity. "FULL" is the largest
// complimentary allocation; admins can still edit every number before saving.
export const GRANT_PRESETS: Record<string, Quotas> = {
  FULL: { storageGb: 5120, transferGb: 10240, projectLimit: 250, buildMinutes: 20000 },
  BUSINESS: pick(PLANS.BUSINESS),
  PRO: pick(PLANS.PRO),
  GROWTH: pick(PLANS.GROWTH),
  STARTER: pick(PLANS.STARTER),
};

function pick(p: PlanDefinition): Quotas {
  return { storageGb: p.storageGb, transferGb: p.transferGb, projectLimit: p.projectLimit, buildMinutes: p.buildMinutes };
}

export const ALERT_THRESHOLDS = [70, 85, 95] as const;
