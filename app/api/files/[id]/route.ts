import { prisma } from "@/lib/db";
import { requireUser, requireWorkspace, type Permission } from "@/lib/auth";
import { HttpError, json, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { createDownloadUrl, deleteObject } from "@/lib/storage";

async function ownedFile(request: Request, id: string, permission: Permission) {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, permission);
  const file = await prisma.storedFile.findFirst({ where: { id, workspaceId: workspace.id } });
  if (!file) throw new HttpError(404, "File not found");
  return { user, workspace, file };
}

/** Short-lived (5 minute) signed download link. */
export const GET = route(async (request: Request, ctx: RouteContext<"/api/files/[id]">) => {
  const { id } = await ctx.params;
  const { file } = await ownedFile(request, id, "file:read");
  return json({ url: await createDownloadUrl(file.pathname), name: file.name });
});

export const DELETE = route(async (request: Request, ctx: RouteContext<"/api/files/[id]">) => {
  const { id } = await ctx.params;
  const { user, workspace, file } = await ownedFile(request, id, "file:delete");
  await deleteObject(file.pathname);
  await prisma.storedFile.delete({ where: { id: file.id } });
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "file.deleted", target: file.name });
  return json({ ok: true });
});
