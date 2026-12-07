import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireUser, requireVerifiedEmail, requireWorkspace } from "@/lib/auth";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { limit } from "@/lib/ratelimit";
import { randomToken, sha256 } from "@/lib/security";
import { appUrl, layout, sendMail } from "@/lib/mailer";

const Body = z.object({
  email: z.string().trim().toLowerCase().email().max(160),
  role: z.enum(["ADMIN", "MEMBER", "VIEWER"]),
});

export const GET = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "members:manage");
  const invites = await prisma.workspaceInvite.findMany({
    where: { workspaceId: workspace.id, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
    select: { id: true, email: true, role: true, expiresAt: true, createdAt: true },
  });
  return json({ invites });
});

/** Emails an invitation link (valid 7 days). The person accepts it while signed in with that email. */
export const POST = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "members:manage");
  requireVerifiedEmail(user);
  await limit({ key: `invite:user:${user.id}`, limit: 20, windowSec: 3600 });
  const body = Body.parse(await readJson(request));
  if (body.role === "ADMIN" && workspace.memberRole !== "OWNER") throw new HttpError(403, "Only the owner can invite admins");
  if (body.email === user.email) throw new HttpError(400, "You are already in this workspace");

  const token = randomToken();
  const invite = await prisma.workspaceInvite.create({
    data: {
      workspaceId: workspace.id,
      email: body.email,
      role: body.role,
      tokenHash: sha256(token),
      invitedById: user.id,
      expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
    },
  });
  const url = `${appUrl()}/invite?token=${encodeURIComponent(token)}`;
  const mail = layout(
    `Join ${workspace.name} on STORLYTIC Cloud`,
    `${user.name} invited you to the workspace "${workspace.name}" as ${body.role.toLowerCase()}. Sign in (or create a free account) with ${body.email} to accept. The invitation is valid for 7 days.`,
    { label: "Accept invitation", url },
  );
  await sendMail({ to: body.email, subject: `Invitation to ${workspace.name} on STORLYTIC Cloud`, ...mail });
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "member.invited", target: body.email, metadata: { role: body.role } });
  return json({ invite: { id: invite.id, email: invite.email, role: invite.role, expiresAt: invite.expiresAt } }, 201);
});
