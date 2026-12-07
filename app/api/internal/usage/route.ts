import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { HttpError, json, readJson, route } from "@/lib/http";

// Called by metering services (storage, CDN, build workers) — never by browsers.
const Body = z.object({
  workspaceId: z.string().min(1),
  storageUsedMb: z.number().int().min(0).optional(),
  transferUsedMb: z.number().int().min(0).optional(),
  buildMinutesUsed: z.number().int().min(0).optional(),
});

function checkKey(request: Request) {
  const expected = process.env.INTERNAL_API_KEY ?? "";
  const given = request.headers.get("x-internal-key") ?? "";
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (!expected || a.length !== b.length || !timingSafeEqual(a, b)) throw new HttpError(401, "Unauthorized");
}

export const POST = route(async (request: Request) => {
  checkKey(request);
  const { workspaceId, ...usage } = Body.parse(await readJson(request));
  const workspace = await prisma.workspace.update({ where: { id: workspaceId }, data: usage }).catch(() => null);
  if (!workspace) throw new HttpError(404, "Workspace not found");
  return json({ ok: true });
});
