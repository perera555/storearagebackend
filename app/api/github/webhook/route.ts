import { prisma } from "@/lib/db";
import { HttpError, json, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { verifyWebhookSignature } from "@/lib/github";
import { createDeployment, deploymentsEnabled } from "@/lib/deploy";
import { projectsWhere, setGitStatus } from "@/lib/git-status";

type Repo = { id: number; full_name: string; html_url: string; private: boolean };
type Payload = {
  action?: string;
  installation?: { id: number };
  repository?: Repo;
  repositories_added?: { id: number }[];
  repositories_removed?: { id: number }[];
  ref?: string;
  after?: string;
  deleted?: boolean;
  head_commit?: { message: string } | null;
};
type Result = { outcome: string; [k: string]: unknown };

/**
 * GitHub App webhook. Signature is verified on the raw body first; each X-GitHub-Delivery is processed
 * once (stored in GitHubDelivery). Events only ever affect workspaces linked to the sending installation.
 */
export const POST = route(async (request: Request) => {
  const raw = await request.text();
  if (!verifyWebhookSignature(raw, request.headers.get("x-hub-signature-256"))) throw new HttpError(401, "Invalid signature");
  const deliveryId = request.headers.get("x-github-delivery") ?? "";
  if (!/^[A-Za-z0-9-]{8,100}$/.test(deliveryId)) throw new HttpError(400, "Missing X-GitHub-Delivery");
  const event = request.headers.get("x-github-event") ?? "unknown";
  const payload = JSON.parse(raw) as Payload;

  try {
    await prisma.gitHubDelivery.create({ data: { id: deliveryId, event, action: payload.action ?? null, outcome: "processing" } });
  } catch (e) {
    if ((e as { code?: string }).code === "P2002") return json({ ok: true, duplicate: true });
    throw e;
  }
  try {
    const result = await handle(event, payload, deliveryId);
    await prisma.gitHubDelivery.update({ where: { id: deliveryId }, data: { outcome: result.outcome, detail: JSON.parse(JSON.stringify(result)) } });
    return json({ ok: true, ...result });
  } catch (e) {
    // Not processed: forget the delivery so GitHub's retry is handled.
    await prisma.gitHubDelivery.delete({ where: { id: deliveryId } }).catch(() => {});
    throw e;
  }
});

async function handle(event: string, p: Payload, deliveryId: string): Promise<Result> {
  if (!p.installation) return { outcome: "ignored", reason: "no installation" };
  const installationId = String(p.installation.id);
  const links = await prisma.gitInstallation.findMany({ where: { installationId }, select: { workspaceId: true } });
  const ws = links.map((l) => l.workspaceId);
  if (!ws.length) return { outcome: "ignored", reason: "installation not linked to a workspace" };

  if (event === "installation") {
    if (p.action === "deleted") {
      const changed = await setGitStatus(projectsWhere(ws), "DISCONNECTED", "The STORLYTIC GitHub App was uninstalled");
      await prisma.gitInstallation.deleteMany({ where: { installationId } });
      await auditAll(ws, "github.uninstalled", { deliveryId, projects: changed });
      return { outcome: "uninstalled", projects: changed };
    }
    if (p.action === "suspend") {
      await prisma.gitInstallation.updateMany({ where: { installationId }, data: { suspendedAt: new Date() } });
      const changed = await setGitStatus({ ...projectsWhere(ws), gitStatus: "CONNECTED" }, "SUSPENDED", "GitHub access to STORLYTIC is suspended");
      await auditAll(ws, "github.suspended", { deliveryId, projects: changed });
      return { outcome: "suspended", projects: changed };
    }
    if (p.action === "unsuspend") {
      await prisma.gitInstallation.updateMany({ where: { installationId }, data: { suspendedAt: null } });
      const changed = await setGitStatus({ ...projectsWhere(ws), gitStatus: "SUSPENDED" }, "CONNECTED", null);
      await auditAll(ws, "github.unsuspended", { deliveryId, projects: changed });
      return { outcome: "unsuspended", projects: changed };
    }
    return { outcome: "ignored", reason: `installation.${p.action}` };
  }

  if (event === "installation_repositories") {
    const removed = (p.repositories_removed ?? []).map((r) => String(r.id));
    const added = (p.repositories_added ?? []).map((r) => String(r.id));
    const off = removed.length ? await setGitStatus(projectsWhere(ws, removed), "DISCONNECTED", "Repository access was removed from the STORLYTIC GitHub App") : 0;
    const on = added.length ? await setGitStatus({ ...projectsWhere(ws, added), gitStatus: "DISCONNECTED" }, "CONNECTED", null) : 0;
    return { outcome: "repositories", disconnected: off, reconnected: on };
  }

  if (event === "repository" && p.repository) {
    const where = projectsWhere(ws, [String(p.repository.id)]);
    if (p.action === "renamed" || p.action === "transferred") {
      const r = await prisma.project.updateMany({ where, data: { repoFullName: p.repository.full_name, repoUrl: p.repository.html_url, repoPrivate: p.repository.private } });
      return { outcome: p.action, projects: r.count };
    }
    if (p.action === "deleted") return { outcome: "deleted", projects: await setGitStatus(where, "DISCONNECTED", "The repository was deleted on GitHub") };
    if (p.action === "privatized" || p.action === "publicized") {
      const r = await prisma.project.updateMany({ where, data: { repoPrivate: p.action === "privatized" } });
      return { outcome: p.action, projects: r.count };
    }
    return { outcome: "ignored", reason: `repository.${p.action}` };
  }

  if (event === "push") return handlePush(p, ws, deliveryId);
  return { outcome: "ignored", reason: event };
}

async function handlePush(p: Payload, ws: string[], deliveryId: string): Promise<Result> {
  if (!p.repository || !p.ref?.startsWith("refs/heads/") || p.deleted || !p.after) return { outcome: "ignored", reason: "not a branch push" };
  const branch = p.ref.slice("refs/heads/".length);
  const sha = p.after;
  const projects = await prisma.project.findMany({ where: projectsWhere(ws, [String(p.repository.id)]) });
  const deployments: string[] = [];
  const skipped: { projectId: string; reason: string }[] = [];

  for (const project of projects) {
    const target = branch === project.branch ? "PRODUCTION" : "PREVIEW";
    let reason: string | null = null;
    if (!project.autoDeploy) reason = "automatic deployments are off";
    else if (project.gitStatus !== "CONNECTED") reason = `GitHub connection: ${project.gitStatusReason ?? project.gitStatus.toLowerCase()}`;
    else if (!deploymentsEnabled()) reason = "deployments are not enabled on this platform yet";
    else if (
      await prisma.deployment.findFirst({
        where: { projectId: project.id, commitSha: sha, branch, target, status: { in: ["QUEUED", "BUILDING", "READY"] } },
        select: { id: true },
      })
    ) {
      reason = "this commit is already deployed";
    }
    if (!reason) {
      try {
        const d = await createDeployment({ project, target, branch, trigger: "git", commit: { sha, message: (p.head_commit?.message ?? "").split("\n")[0].slice(0, 200) } });
        deployments.push(d.id);
        continue;
      } catch (e) {
        reason = e instanceof HttpError ? e.message : "internal error";
      }
    }
    skipped.push({ projectId: project.id, reason });
    await audit({ actorId: null, workspaceId: project.workspaceId, action: "deployment.skipped", target: project.slug, metadata: { reason, deliveryId, branch, sha } });
  }
  return { outcome: "push", deployments, skipped };
}

async function auditAll(workspaceIds: string[], action: string, metadata: Record<string, string | number>) {
  for (const workspaceId of workspaceIds) await audit({ actorId: null, workspaceId, action, metadata });
}
