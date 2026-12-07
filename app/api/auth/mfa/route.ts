import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { json, route } from "@/lib/http";

/** MFA status only. Secrets are never returned after setup. */
export const GET = route(async (request: Request) => {
  const user = await requireAdmin(request);
  const left = await prisma.mfaRecoveryCode.count({ where: { userId: user.id, usedAt: null } });
  return json({ enabled: Boolean(user.mfaEnabledAt), enabledAt: user.mfaEnabledAt, recoveryCodesLeft: left, hasAdminPin: Boolean(user.adminPinHash) });
});
