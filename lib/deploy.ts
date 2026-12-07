import { readdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { prisma } from "./db";
import { HttpError } from "./http";
import { requireUser, requireWorkspace, type Permission } from "./auth";
import { randomToken } from "./security";
import { latestCommit, repoAccessById } from "./github";
import type { Deployment, DeploymentTarget, Project } from "./generated/prisma/client";

/** Off until build servers exist, so nothing waits forever in the queue (DEPLOYMENTS_ENABLED=true turns it on). */
export const deploymentsEnabled = () => process.env.DEPLOYMENTS_ENABLED === "true";
export const baseDomain = () => process.env.DEPLOY_BASE_DOMAIN ?? "localhost";
/** Public URL for a host label, e.g. https://my-site.storlyticcloud.com (local: http://my-site.localhost:8080). */
export const urlFor = (label: string) => (process.env.DEPLOY_URL_TEMPLATE ?? "https://{host}").replace("{host}", `${label}.${baseDomain()}`);
const MAX_ACTIVE_PER_WORKSPACE = 5;
const RESERVED = new Set(["www", "api", "app", "admin", "dashboard", "cname", "mail", "status", "docs", "blog", "help", "storlytic"]);

/** Local fixture sources (`local:<name>` in worker/fixtures) exist only for development tests, never on Vercel. */
export const localSourcesAllowed = () => process.env.ALLOW_LOCAL_SOURCES === "1" && !process.env.VERCEL && process.env.NODE_ENV !== "production";
const FIXTURES = () => path.join(process.cwd(), "worker", "fixtures");

export function readLocalDir(name: string, root: string) {
  if (!localSourcesAllowed() || !/^[a-z0-9-]+$/.test(name) || root.includes("..")) throw new HttpError(400, "Local sources are not available");
  const dir = path.join(FIXTURES(), name, root);
  if (!existsSync(dir)) throw new HttpError(404, "Repository not found");
  const files = readdirSync(dir, { withFileTypes: true }).map((d) => (d.isDirectory() ? `${d.name}/` : d.name));
  const read = (f: string) => (files.includes(f) ? readFileSync(path.join(dir, f), "utf8") : null);
  return { files, packageJson: read("package.json"), nvmrc: read(".nvmrc") };
}

/** Project in the caller's workspace (tenant isolation), with the role check applied. */
export async function ownedProject(request: Request, id: string, permission: Permission) {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, permission);
  const project = await prisma.project.findFirst({ where: { id, workspaceId: workspace.id } });
  if (!project) throw new HttpError(404, "Project not found");
  return { user, workspace, project };
}

export async function ownedDeployment(request: Request, id: string, permission: Permission) {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, permission);
  const deployment = await prisma.deployment.findFirst({ where: { id, workspaceId: workspace.id }, include: { project: true } });
  if (!deployment) throw new HttpError(404, "Deployment not found");
  return { user, workspace, deployment };
}

export async function uniqueSubdomain(name: string) {
  let label = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "site";
  if (RESERVED.has(label)) label = `${label}-site`;
  for (let i = 0; i < 5; i++) {
    const candidate = i === 0 ? label : `${label}-${randomAlias(4)}`;
    if (!(await prisma.project.findUnique({ where: { subdomain: candidate } }))) return candidate;
  }
  throw new HttpError(409, "Could not reserve a website address. Try another project name.");
}

function randomAlias(len = 8) {
  return randomToken(16).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, len).padEnd(len, "0");
}

export function buildConfig(p: Project) {
  return {
    framework: p.framework,
    rootDirectory: p.rootDirectory,
    packageManager: p.packageManager,
    installCommand: p.installCommand,
    buildCommand: p.buildCommand,
    outputDirectory: p.outputDirectory,
    startCommand: p.startCommand,
    nodeVersion: p.nodeVersion,
  };
}

/** Creates a QUEUED deployment. The build itself runs in a separate worker, never in this API. */
export async function createDeployment(opts: {
  project: Project;
  target: DeploymentTarget;
  branch: string;
  trigger: "manual" | "git" | "redeploy";
  userId?: string;
  commit?: { sha: string; message: string };
}) {
  const { project } = opts;
  if (!deploymentsEnabled()) throw new HttpError(503, "Deployments are not available yet: STORLYTIC build servers are coming soon.");
  if (!project.repoFullName || !project.subdomain || !project.repoId) throw new HttpError(400, "Connect a repository to this project first");
  if (project.gitStatus !== "CONNECTED") {
    throw new HttpError(409, `This project's GitHub connection needs attention: ${project.gitStatusReason ?? project.gitStatus.toLowerCase()}. Reconnect the repository to deploy.`);
  }
  const active = await prisma.deployment.count({ where: { workspaceId: project.workspaceId, status: { in: ["QUEUED", "BUILDING"] } } });
  if (active >= MAX_ACTIVE_PER_WORKSPACE) throw new HttpError(429, `At most ${MAX_ACTIVE_PER_WORKSPACE} deployments can be queued or building at once`);

  let commit = opts.commit;
  if (!commit) {
    if (project.repoFullName.startsWith("local:")) commit = { sha: "local", message: "Local test source" };
    else {
      // By immutable repository id, so renames and transfers cannot point a project at another repository.
      const { token } = await repoAccessById(project.workspaceId, project.repoId);
      commit = await latestCommit(project.repoId, opts.branch, token);
    }
  }
  return prisma.deployment.create({
    data: {
      projectId: project.id,
      workspaceId: project.workspaceId,
      target: opts.target,
      trigger: opts.trigger,
      branch: opts.branch,
      commitSha: commit.sha,
      commitMessage: commit.message,
      alias: `${project.subdomain}-${randomAlias()}`,
      framework: project.framework,
      config: buildConfig(project),
      createdById: opts.userId,
    },
  });
}

export function publicDeployment(d: Deployment, project?: Pick<Project, "productionDeploymentId" | "subdomain" | "name">) {
  const { cancelRequested, workerId, config, ...rest } = d;
  void workerId;
  return {
    ...rest,
    cancelRequested,
    config,
    url: d.status === "READY" ? urlFor(d.alias) : null,
    isProduction: project?.productionDeploymentId === d.id,
    ...(project ? { projectName: project.name } : {}),
  };
}

export function publicProject(p: Project) {
  return { ...p, url: p.subdomain && p.productionDeploymentId ? urlFor(p.subdomain) : null, hostname: p.subdomain ? `${p.subdomain}.${baseDomain()}` : null };
}
