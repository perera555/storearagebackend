import { z } from "zod";
import { prisma } from "./db";
import { seal } from "./secretbox";

export const EnvInput = z.object({
  key: z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, "Names may contain letters, digits and _, and must not start with a digit"),
  value: z.string().max(32_768),
  targets: z.array(z.enum(["PRODUCTION", "PREVIEW", "DEVELOPMENT"])).min(1).default(["PRODUCTION", "PREVIEW", "DEVELOPMENT"]),
});
export type EnvInput = z.infer<typeof EnvInput>;

/** Upserts variables; values are encrypted before they reach the database. */
export async function saveEnvVars(projectId: string, vars: EnvInput[]) {
  for (const v of vars) {
    const data = { valueEnc: seal(v.value), targets: v.targets };
    await prisma.envVar.upsert({ where: { projectId_key: { projectId, key: v.key } }, create: { projectId, key: v.key, ...data }, update: data });
  }
}

/** API view: the value never leaves the server. */
export const maskedEnv = (e: { id: string; key: string; targets: string[]; updatedAt: Date }) => ({
  id: e.id,
  key: e.key,
  targets: e.targets,
  updatedAt: e.updatedAt,
  value: "••••••••",
});
