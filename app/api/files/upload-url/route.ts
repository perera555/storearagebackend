import { z } from "zod";
import { requireUser, requireWorkspace, requireVerifiedEmail } from "@/lib/auth";
import { activeGrantFor, computeEntitlements, GB, storageUsedBytes } from "@/lib/entitlements";
import { HttpError, json, readJson, route } from "@/lib/http";
import { assertAllowedFile, createUploadUrl, MAX_FILE_BYTES, newPathname, sanitizeFileName } from "@/lib/storage";

const Body = z.object({
  name: z.string().trim().min(1).max(255),
  sizeBytes: z.number().int().min(1),
  contentType: z.string().trim().max(150).default("application/octet-stream"),
});

/** Step 1 of an upload: check quota, then hand out a presigned URL for exactly one file. */
export const POST = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "file:write");
  requireVerifiedEmail(user);
  const body = Body.parse(await readJson(request));

  const name = sanitizeFileName(body.name);
  assertAllowedFile(name);
  if (body.sizeBytes > MAX_FILE_BYTES) throw new HttpError(413, "Files can be at most 500 MB");

  const [grant, used] = await Promise.all([activeGrantFor(workspace.id), storageUsedBytes(workspace)]);
  const limitBytes = computeEntitlements(workspace, grant).storageGb * GB;
  if (used + body.sizeBytes > limitBytes) {
    throw new HttpError(402, "Not enough storage left on your plan. Upgrade to upload more.");
  }

  const pathname = newPathname(workspace.id, name);
  const { uploadUrl, expiresAt } = await createUploadUrl(pathname, body.sizeBytes, body.contentType);
  return json({ uploadUrl, pathname, name, expiresAt });
});
