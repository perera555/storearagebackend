import { requireVerifiedEmail } from "@/lib/auth";
import { HttpError, json, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { createDeployment, ownedDeployment, publicDeployment } from "@/lib/deploy";

/** Builds the same commit again with the project's current settings and environment variables. */
export const POST = route(async (request: Request, ctx: RouteContext<"/api/deployments/[id]/redeploy">) => {
  const { id } = await ctx.params;
  const { user, workspace, deployment } = await ownedDeployment(request, id, "project:write");
  requireVerifiedEmail(user);
  const { project } = deployment;
  if (!deployment.commitSha) throw new HttpError(400, "This deployment has no commit to rebuild");
  const d = await createDeployment({
    project,
    target: deployment.target,
    branch: deployment.branch,
    trigger: "redeploy",
    userId: user.id,
    commit: { sha: deployment.commitSha, message: deployment.commitMessage ?? "" },
  });
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "deployment.redeployed", target: project.slug, metadata: { from: deployment.id, deploymentId: d.id } });
  return json({ deployment: publicDeployment(d, project) }, 201);
});
