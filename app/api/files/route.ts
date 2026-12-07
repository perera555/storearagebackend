import { prisma } from "@/lib/db";
import { requireUser, requireWorkspace } from "@/lib/auth";
import { json, route } from "@/lib/http";
import { storageConfigured, MAX_FILE_BYTES } from "@/lib/storage";

export const GET = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "file:read");
  const files = await prisma.storedFile.findMany({
    where: { workspaceId: workspace.id },
    orderBy: { createdAt: "desc" },
    take: 500,
  });
  return json({
    enabled: storageConfigured(),
    maxFileBytes: MAX_FILE_BYTES,
    files: files.map((f) => ({
      id: f.id,
      name: f.name,
      contentType: f.contentType,
      sizeBytes: Number(f.sizeBytes),
      createdAt: f.createdAt,
    })),
  });
});
