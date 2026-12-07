import { prisma } from "./db";
import type { Prisma } from "./generated/prisma/client";

export async function audit(entry: {
  actorId?: string | null;
  workspaceId?: string | null;
  action: string;
  target?: string | null;
  metadata?: Prisma.InputJsonValue;
}) {
  await prisma.auditEvent.create({
    data: {
      actorId: entry.actorId ?? null,
      workspaceId: entry.workspaceId ?? null,
      action: entry.action,
      target: entry.target ?? null,
      metadata: entry.metadata,
    },
  });
}

export function slugify(input: string) {
  return (
    input
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "project"
  );
}
