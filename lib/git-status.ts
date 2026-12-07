import { prisma } from "./db";
import type { GitConnection, Prisma } from "./generated/prisma/client";

/** Projects in the given workspaces whose GitHub repository id is one of `repoIds` (or any GitHub repo if omitted). */
export function projectsWhere(workspaceIds: string[], repoIds?: string[]): Prisma.ProjectWhereInput {
  return {
    workspaceId: { in: workspaceIds },
    repoId: repoIds ? { in: repoIds } : { not: null },
    NOT: { repoFullName: { startsWith: "local:" } },
  };
}

/** Sets the GitHub connection status of matching projects; returns the number changed. */
export async function setGitStatus(where: Prisma.ProjectWhereInput, status: GitConnection, reason: string | null) {
  const r = await prisma.project.updateMany({
    where: { ...where, NOT: [where.NOT ?? {}, { gitStatus: status, gitStatusReason: reason }].flat() },
    data: { gitStatus: status, gitStatusReason: reason, gitStatusAt: new Date() },
  });
  return r.count;
}
