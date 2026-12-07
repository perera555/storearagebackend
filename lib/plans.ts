// Plan catalogue. The free tier is set above Vercel's free Hobby plan
// (Hobby: 1 GB Blob storage, 100 GB transfer, 200 projects). Prices are placeholders
// until provider costs are modelled — see README.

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
  // Every customer starts here for free; to get more they buy a plan or add-ons.
  FREE: { tier: "FREE", name: "Free", priceUsd: 0, storageGb: 15, transferGb: 150, projectLimit: 250, buildMinutes: 1000, bestFor: "Personal projects — more than most free tiers" },
  STARTER: { tier: "STARTER", name: "Starter", priceUsd: 5, storageGb: 50, transferGb: 300, projectLimit: 300, buildMinutes: 2000, bestFor: "Personal sites and side projects" },
  GROWTH: { tier: "GROWTH", name: "Growth", priceUsd: 15, storageGb: 200, transferGb: 1024, projectLimit: 500, buildMinutes: 4000, bestFor: "Freelancers" },
  PRO: { tier: "PRO", name: "Pro", priceUsd: 39, storageGb: 750, transferGb: 3072, projectLimit: 1000, buildMinutes: 8000, bestFor: "Agencies and growing apps" },
  BUSINESS: { tier: "BUSINESS", name: "Business", priceUsd: 99, storageGb: 2560, transferGb: 8192, projectLimit: 2500, buildMinutes: 20000, bestFor: "Small businesses" },
};

// Extra capacity any registered customer can buy on top of their plan (recurring monthly).
export const ADDON_KEYS = ["STORAGE", "TRANSFER", "BUILD"] as const;
export type AddonKey = (typeof ADDON_KEYS)[number];

export type AddonDefinition = { key: AddonKey; name: string; unit: string; priceUsd: number } & Partial<Quotas>;

export const ADDONS: Record<AddonKey, AddonDefinition> = {
  STORAGE: { key: "STORAGE", name: "Extra storage", unit: "+100 GB", priceUsd: 5, storageGb: 100 },
  TRANSFER: { key: "TRANSFER", name: "Extra transfer", unit: "+500 GB / month", priceUsd: 10, transferGb: 500 },
  BUILD: { key: "BUILD", name: "Extra build minutes", unit: "+1,000 min / month", priceUsd: 5, buildMinutes: 1000 },
};

export const MAX_ADDON_QTY = 50;

export type AddonQuantities = Record<AddonKey, number>;

/** Workspace column holding each add-on's purchased quantity. */
export const ADDON_FIELD = {
  STORAGE: "addonStorageQty",
  TRANSFER: "addonTransferQty",
  BUILD: "addonBuildQty",
} as const satisfies Record<AddonKey, string>;

/** Plan quotas plus purchased add-ons. */
export function planWithAddons(plan: PlanTierName, addons: AddonQuantities): Quotas {
  const p = PLANS[plan];
  return {
    storageGb: p.storageGb + addons.STORAGE * (ADDONS.STORAGE.storageGb ?? 0),
    transferGb: p.transferGb + addons.TRANSFER * (ADDONS.TRANSFER.transferGb ?? 0),
    projectLimit: p.projectLimit,
    buildMinutes: p.buildMinutes + addons.BUILD * (ADDONS.BUILD.buildMinutes ?? 0),
  };
}

// Presets an admin can pick when giving a chosen person free capacity.
// "FULL" is the largest fully-free allocation; every number can still be edited.
export const GRANT_PRESETS: Record<string, Quotas> = {
  FULL: { storageGb: 5120, transferGb: 16384, projectLimit: 5000, buildMinutes: 50000 },
  BUSINESS: pick(PLANS.BUSINESS),
  PRO: pick(PLANS.PRO),
  GROWTH: pick(PLANS.GROWTH),
  STARTER: pick(PLANS.STARTER),
};

function pick(p: PlanDefinition): Quotas {
  return { storageGb: p.storageGb, transferGb: p.transferGb, projectLimit: p.projectLimit, buildMinutes: p.buildMinutes };
}

export const ALERT_THRESHOLDS = [70, 85, 95] as const;
