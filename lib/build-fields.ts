import { z } from "zod";
import { FRAMEWORK_IDS, NODE_VERSIONS } from "./frameworks";

const cmd = z
  .string()
  .trim()
  .max(500)
  .regex(/^[^\n\r]*$/, "must be one line")
  .nullish()
  .transform((v) => v || null);
const dir = z
  .string()
  .trim()
  .max(200)
  .regex(/^(?!.*\.\.)(?!\/)[A-Za-z0-9._\-/]*$/, "must be a relative folder")
  .nullish();

/** Build settings a customer may set or override. Commands only ever run inside the isolated build container. */
export const BuildFields = {
  framework: z.enum(FRAMEWORK_IDS),
  rootDirectory: dir.transform((v) => (v ?? "").replace(/^\.\/?|\/$/g, "")),
  installCommand: cmd,
  buildCommand: cmd,
  outputDirectory: dir.transform((v) => v || null),
  startCommand: cmd,
  nodeVersion: z.enum(NODE_VERSIONS),
  packageManager: z.enum(["npm", "pnpm", "yarn", "bun"]),
};
