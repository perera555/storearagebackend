import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireUser } from "@/lib/auth";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { limit } from "@/lib/ratelimit";
import { sha256 } from "@/lib/security";

const Body = z.object({ token: z.string().min(20).max(200) });

/** Accepts an invitation. The signed-in account's email must match the invited email. */
export const POST = route(async (request: Request) => {
  const user = await requireUser(request);
  await limit({ key: `invite-accept:user:${user.id}`, limit: 10, windowSec: 15 * 60 });
  const { token } = Body.parse(await readJson(request));
  const invite = await prisma.workspaceInvite.findUnique({ where: { tokenHash: sha256(token) }, include: { workspace: { select: { id: true, name: true } } } });
  const invalid = new HttpError(400, "This invitation is invalid or has expired");
  if (!invite || invite.acceptedAt || invite.revokedAt || invite.expiresAt <= new Date()) throw invalid;
  if (invite.email !== user.email.toLowerCase()) throw new HttpError(403, `This invitation was sent to a different email address. Sign in as ${invite.email.replace(/(^.).*(@.*$)/, "$1***$2")}.`);

  const claimed = await prisma.workspaceInvite.updateMany({ where: { id: invite.id, acceptedAt: null }, data: { acceptedAt: new Date() } });
  if (claimed.count !== 1) throw invalid;
  await prisma.membership.upsert({
    where: { workspaceId_userId: { workspaceId: invite.workspaceId, userId: user.id } },
    update: {},
    create: { workspaceId: invite.workspaceId, userId: user.id, role: invite.role },
  });
  // Accepting an emailed link proves the email address.
  if (!user.emailVerifiedAt) await prisma.user.update({ where: { id: user.id }, data: { emailVerifiedAt: new Date() } });
  await audit({ actorId: user.id, workspaceId: invite.workspaceId, action: "member.joined", target: user.email, metadata: { role: invite.role } });
  return json({ ok: true, workspace: invite.workspace, role: invite.role });
});
