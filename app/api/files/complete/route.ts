import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireUser, requireWorkspace } from "@/lib/auth";
import { activeGrantFor, computeEntitlements, GB, storageUsedBytes } from "@/lib/entitlements";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { deleteObject, sanitizeFileName, statObject, workspacePrefix } from "@/lib/storage";

const Body = z.object({
  pathname: z.string().min(1).max(400),
  name: z.string().trim().min(1).max(255),
});

/** Step 2 of an upload: verify the object really exists, measure it, and count it. */
export const POST = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "file:write");
  const body = Body.parse(await readJson(request));

  // Tenant isolation: only paths issued for this workspace can be claimed.
  if (!body.pathname.startsWith(workspacePrefix(workspace.id)) || body.pathname.includes("..")) {
    throw new HttpError(403, "Invalid file path");
  }
  const existing = await prisma.storedFile.findUnique({ where: { pathname: body.pathname } });
  if (existing) return json({ file: { id: existing.id } });

  const object = await statObject(body.pathname);
  if (!object) throw new HttpError(404, "Upload not found. Please try again.");

  const [grant, used] = await Promise.all([activeGrantFor(workspace.id), storageUsedBytes(workspace)]);
  const limitBytes = computeEntitlements(workspace, grant).storageGb * GB;
  if (used + object.size > limitBytes) {
    await deleteObject(body.pathname);
    throw new HttpError(402, "Not enough storage left on your plan. The upload was removed.");
  }

  const file = await prisma.storedFile.create({
    data: {
      workspaceId: workspace.id,
      pathname: body.pathname,
      name: sanitizeFileName(body.name),
      contentType: object.contentType || "application/octet-stream",
      sizeBytes: BigInt(object.size),
      uploadedBy: user.id,
    },
  });
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "file.uploaded", target: file.name, metadata: { sizeBytes: object.size } });
  return json({ file: { id: file.id, name: file.name, sizeBytes: object.size } }, 201);
});
