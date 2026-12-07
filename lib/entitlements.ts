import type { CapacityGrant, Workspace } from "./generated/prisma/client";
import { prisma } from "./db";
import { ALERT_THRESHOLDS, ADDON_KEYS, ADDONS, PLANS, planWithAddons, type AddonQuantities, type PlanTierName, type Quotas } from "./plans";

export function isGrantActive(g: Pick<CapacityGrant, "revokedAt" | "expiresAt" | "startsAt">, now = new Date()) {
  return !g.revokedAt && g.startsAt <= now && (!g.expiresAt || g.expiresAt > now);
}

export async function activeGrantFor(workspaceId: string) {
  const now = new Date();
  return prisma.capacityGrant.findFirst({
    where: {
      workspaceId,
      revokedAt: null,
      startsAt: { lte: now },
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    orderBy: { createdAt: "desc" },
  });
}

type BillingShape = Pick<Workspace, "plan" | "addonStorageQty" | "addonTransferQty" | "addonBuildQty">;

export function addonsOf(w: BillingShape): AddonQuantities {
  return { STORAGE: w.addonStorageQty, TRANSFER: w.addonTransferQty, BUILD: w.addonBuildQty };
}

/**
 * Effective quotas = (plan + purchased add-ons), or an admin's free grant if that
 * is larger, per metric. A grant never reduces what a customer already has.
 */
export function computeEntitlements(workspace: BillingShape, grant: CapacityGrant | null) {
  const base = planWithAddons(workspace.plan as PlanTierName, addonsOf(workspace));
  const q: Quotas = {
    storageGb: Math.max(base.storageGb, grant?.storageGb ?? 0),
    transferGb: Math.max(base.transferGb, grant?.transferGb ?? 0),
    projectLimit: Math.max(base.projectLimit, grant?.projectLimit ?? 0),
    buildMinutes: Math.max(base.buildMinutes, grant?.buildMinutes ?? 0),
  };
  return { ...q, source: grant ? ("GRANT" as const) : ("PLAN" as const), complimentary: Boolean(grant) };
}

function meter(used: number, limit: number) {
  const percent = limit > 0 ? Math.min(100, Math.round((used / limit) * 1000) / 10) : 0;
  const level = [...ALERT_THRESHOLDS].reverse().find((t) => percent >= t) ?? null;
  return { used, limit, percent, alert: level };
}

export const GB = 1024 ** 3;

/** Stored bytes = customer files in object storage + other metered storage (artifacts etc.). */
export async function storageUsedBytes(workspace: Pick<Workspace, "id" | "storageUsedMb">) {
  const agg = await prisma.storedFile.aggregate({ where: { workspaceId: workspace.id }, _sum: { sizeBytes: true } });
  return Number(agg._sum.sizeBytes ?? BigInt(0)) + workspace.storageUsedMb * 1024 * 1024;
}

export async function workspaceSummary(workspace: Workspace) {
  const [grant, projectCount, usedBytes, fileCount] = await Promise.all([
    activeGrantFor(workspace.id),
    prisma.project.count({ where: { workspaceId: workspace.id } }),
    storageUsedBytes(workspace),
    prisma.storedFile.count({ where: { workspaceId: workspace.id } }),
  ]);
  const ent = computeEntitlements(workspace, grant);
  const usage = {
    storage: meter(usedBytes / GB, ent.storageGb),
    files: fileCount,
    transfer: meter(workspace.transferUsedMb / 1024, ent.transferGb),
    projects: meter(projectCount, ent.projectLimit),
    buildMinutes: meter(workspace.buildMinutesUsed, ent.buildMinutes),
  };
  const periodReset = new Date(workspace.usagePeriodStart);
  periodReset.setMonth(periodReset.getMonth() + 1);

  return {
    workspace: {
      id: workspace.id,
      name: workspace.name,
      slug: workspace.slug,
      plan: workspace.plan,
      planDetails: PLANS[workspace.plan],
      createdAt: workspace.createdAt,
      usagePeriodStart: workspace.usagePeriodStart,
      usagePeriodReset: periodReset,
      subscription: workspace.subscriptionId
        ? {
            status: workspace.subscriptionStatus,
            currentPeriodEnd: workspace.currentPeriodEnd,
            cancelAtPeriodEnd: workspace.cancelAtPeriodEnd,
          }
        : null,
    },
    entitlements: ent,
    addons: ADDON_KEYS.map((key) => ({ ...ADDONS[key], qty: addonsOf(workspace)[key] })),
    usage,
    grant: grant
      ? { id: grant.id, label: grant.label, reason: grant.reason, startsAt: grant.startsAt, expiresAt: grant.expiresAt }
      : null,
  };
}
