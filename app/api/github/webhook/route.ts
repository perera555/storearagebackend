import { prisma } from "@/lib/db";
import { HttpError, json, route } from "@/lib/http";
import { verifyWebhookSignature } from "@/lib/github";
import { createDeployment } from "@/lib/deploy";

type Push = {
  ref: string;
  after: string;
  deleted?: boolean;
  repository: { id: number };
  installation?: { id: number };
  head_commit?: { message: string } | null;
};

/** GitHub App webhook. The signature is verified on the raw body before anything is parsed. */
export const POST = route(async (request: Request) => {
  const raw = await request.text();
  if (!verifyWebhookSignature(raw, request.headers.get("x-hub-signature-256"))) throw new HttpError(401, "Invalid signature");
  const event = request.headers.get("x-github-event");
  const payload = JSON.parse(raw);

  if (event === "installation" && payload.action === "deleted") {
    const r = await prisma.gitInstallation.deleteMany({ where: { installationId: String(payload.installation.id) } });
    return json({ ok: true, unlinked: r.count });
  }
  if (event !== "push") return json({ ok: true, ignored: event });

  const push = payload as Push;
  if (push.deleted || !push.ref.startsWith("refs/heads/") || !push.installation) return json({ ok: true, ignored: "not a branch push" });
  const branch = push.ref.slice("refs/heads/".length);
  // Only projects whose workspace is linked to the installation that sent this event.
  const links = await prisma.gitInstallation.findMany({ where: { installationId: String(push.installation.id) }, select: { workspaceId: true } });
  const projects = await prisma.project.findMany({
    where: { repoId: String(push.repository.id), autoDeploy: true, workspaceId: { in: links.map((l) => l.workspaceId) } },
  });
  const created: string[] = [];
  for (const project of projects) {
    const d = await createDeployment({
      project,
      target: branch === project.branch ? "PRODUCTION" : "PREVIEW",
      branch,
      trigger: "git",
      commit: { sha: push.after, message: (push.head_commit?.message ?? "").split("\n")[0].slice(0, 200) },
    }).catch(() => null);
    if (d) created.push(d.id);
  }
  return json({ ok: true, deployments: created });
});
