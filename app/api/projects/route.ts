import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireUser, requireWorkspace, requireVerifiedEmail } from "@/lib/auth";
import { activeGrantFor, computeEntitlements } from "@/lib/entitlements";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit, slugify } from "@/lib/audit";

const Body = z.object({
  name: z.string().trim().min(2).max(60),
  framework: z.enum(["nextjs", "react", "node", "static"]).default("nextjs"),
  repoUrl: z
    .string()
    .trim()
    .url()
    .refine((u) => u.startsWith("https://github.com/"), "must be a https://github.com/ URL")
    .optional()
    .or(z.literal("").transform(() => undefined)),
  branch: z.string().trim().min(1).max(100).default("main"),
});

export const GET = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "workspace:read");
  const projects = await prisma.project.findMany({
    where: { workspaceId: workspace.id },
    orderBy: { createdAt: "desc" },
  });
  return json({ projects });
});

export const POST = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "project:write");
  requireVerifiedEmail(user);
  const body = Body.parse(await readJson(request));

  // Server-side entitlement check: the UI never decides access by itself.
  const [grant, count] = await Promise.all([
    activeGrantFor(workspace.id),
    prisma.project.count({ where: { workspaceId: workspace.id } }),
  ]);
  const ent = computeEntitlements(workspace, grant);
  if (count >= ent.projectLimit) {
    throw new HttpError(402, `Project limit reached (${ent.projectLimit}). Upgrade your plan to add more projects.`);
  }

  const slug = slugify(body.name);
  const taken = await prisma.project.findUnique({ where: { workspaceId_slug: { workspaceId: workspace.id, slug } } });
  if (taken) throw new HttpError(409, "You already have a project with this name");

  const project = await prisma.project.create({
    data: {
      workspaceId: workspace.id,
      name: body.name,
      slug,
      framework: body.framework,
      repoUrl: body.repoUrl,
      branch: body.branch,
    },
  });
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "project.created", target: project.slug });
  return json({ project }, 201);
});
