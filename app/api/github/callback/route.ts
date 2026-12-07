import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireUser, requireWorkspace } from "@/lib/auth";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { limit } from "@/lib/ratelimit";
import { verifyInstallState, verifyInstallationOwnership } from "@/lib/github";

const Body = z.object({ installationId: z.string().regex(/^\d{1,20}$/), state: z.string().min(10), code: z.string().min(5).max(200) });

export const POST = route(async (request: Request) => {
  const user = await requireUser(request);
  await limit({ key: `gh-callback:user:${user.id}`, limit: 10, windowSec: 900 });
  const body = Body.parse(await readJson(request));
  const workspaceId = await verifyInstallState(body.state, user.id);
  const workspace = await requireWorkspace(new Request(request.url, { headers: { "x-workspace-id": workspaceId } }), user, "members:manage");
  if (workspace.id !== workspaceId) throw new HttpError(403, "Workspace mismatch");
  const account = await verifyInstallationOwnership(body.code, body.installationId);
  const data = { installationId: body.installationId, ...account, createdById: user.id };
  await prisma.gitInstallation.upsert({ where: { workspaceId }, create: { workspaceId, ...data }, update: data });
  await audit({ actorId: user.id, workspaceId, action: "github.connected", target: account.accountLogin });
  return json({ ok: true, account: account.accountLogin });
});
