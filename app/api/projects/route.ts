import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireUser, requireWorkspace, requireVerifiedEmail } from "@/lib/auth";
import { activeGrantFor, computeEntitlements } from "@/lib/entitlements";
import { HttpError, json, readJson, route } from "@/lib/http";
import { audit, slugify } from "@/lib/audit";
import { repoAccess } from "@/lib/github";
import { createDeployment, localSourcesAllowed, publicDeployment, publicProject, readLocalDir, uniqueSubdomain } from "@/lib/deploy";
import { BuildFields } from "@/lib/build-fields";
import { EnvInput, saveEnvVars } from "@/lib/envvars";

const Body = z.object({
  name: z.string().trim().min(2).max(60),
  repo: z.string().trim().max(201).optional(),
  branch: z.string().trim().min(1).max(100).default("main"),
  ...BuildFields,
  framework: BuildFields.framework.default("nextjs"),
  nodeVersion: BuildFields.nodeVersion.default("22"),
  packageManager: BuildFields.packageManager.default("npm"),
  env: z.array(EnvInput).max(100).default([]),
  deploy: z.boolean().default(false),
});

export const GET = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "workspace:read");
  const projects = await prisma.project.findMany({
    where: { workspaceId: workspace.id },
    orderBy: { createdAt: "desc" },
    include: { deployments: { orderBy: { createdAt: "desc" }, take: 1 } },
  });
  return json({
    projects: projects.map(({ deployments, ...p }) => ({
      ...publicProject(p),
      latestDeployment: deployments[0] ? publicDeployment(deployments[0], p) : null,
    })),
  });
});

/** Creates a project, optionally importing a repository (access checked through GitHub) and queueing the first deployment. */
export const POST = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "project:write");
  requireVerifiedEmail(user);
  const body = Body.parse(await readJson(request));

  const [grant, count] = await Promise.all([activeGrantFor(workspace.id), prisma.project.count({ where: { workspaceId: workspace.id } })]);
  const ent = computeEntitlements(workspace, grant);
  if (count >= ent.projectLimit) throw new HttpError(402, `Project limit reached (${ent.projectLimit}). Upgrade your plan to add more projects.`);

  const slug = slugify(body.name);
  if (await prisma.project.findUnique({ where: { workspaceId_slug: { workspaceId: workspace.id, slug } } })) {
    throw new HttpError(409, "You already have a project with this name");
  }

  let repo: { fullName: string; id: string; private: boolean } | null = null;
  if (body.repo?.startsWith("local:")) {
    if (!localSourcesAllowed()) throw new HttpError(400, "Repository must look like owner/name");
    readLocalDir(body.repo.slice(6), "");
    repo = { fullName: body.repo, id: body.repo, private: false };
  } else if (body.repo) {
    const { repo: info } = await repoAccess(workspace.id, body.repo);
    repo = { fullName: info.full_name, id: String(info.id), private: info.private };
  }
  if (body.deploy && !repo) throw new HttpError(400, "Choose a repository to deploy");

  const project = await prisma.project.create({
    data: {
      workspaceId: workspace.id,
      name: body.name,
      slug,
      branch: body.branch,
      framework: body.framework,
      rootDirectory: body.rootDirectory,
      installCommand: body.installCommand,
      buildCommand: body.buildCommand,
      outputDirectory: body.outputDirectory,
      startCommand: body.startCommand,
      nodeVersion: body.nodeVersion,
      packageManager: body.packageManager,
      ...(repo
        ? {
            repoFullName: repo.fullName,
            repoId: repo.id,
            repoPrivate: repo.private,
            repoUrl: repo.fullName.startsWith("local:") ? null : `https://github.com/${repo.fullName}`,
            subdomain: await uniqueSubdomain(body.name),
            status: body.deploy ? ("BUILDING" as const) : ("READY" as const),
          }
        : {}),
    },
  });
  await saveEnvVars(project.id, body.env);
  await audit({ actorId: user.id, workspaceId: workspace.id, action: repo ? "project.imported" : "project.created", target: project.slug });

  const deployment = body.deploy
    ? await createDeployment({ project, target: "PRODUCTION", branch: project.branch, trigger: "manual", userId: user.id })
    : null;
  return json({ project: publicProject(project), deployment: deployment ? publicDeployment(deployment, project) : null }, 201);
});
