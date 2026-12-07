import { resolveTxt } from "node:dns/promises";
import { prisma } from "@/lib/db";
import { HttpError, json, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { limit } from "@/lib/ratelimit";
import { ownedProject } from "@/lib/deploy";
import { domainView } from "@/lib/domains";

/** Ownership check: the TXT record _storlytic.<domain> must contain the domain's token. */
export const POST = route(async (request: Request, ctx: RouteContext<"/api/projects/[id]/domains/[domainId]/verify">) => {
  const { id, domainId } = await ctx.params;
  const { user, workspace, project } = await ownedProject(request, id, "project:write");
  await limit({ key: `domain-verify:${domainId}`, limit: 20, windowSec: 3600 });
  const d = await prisma.domain.findFirst({ where: { id: domainId, projectId: project.id } });
  if (!d) throw new HttpError(404, "Domain not found");
  if (d.verifiedAt) return json({ domain: domainView(d) });
  const records = await resolveTxt(`_storlytic.${d.hostname}`).catch(() => [] as string[][]);
  if (!records.some((r) => r.join("") === d.verificationToken)) {
    throw new HttpError(400, "TXT record not found yet. DNS changes can take up to an hour; try again later.");
  }
  const updated = await prisma.domain.update({ where: { id: d.id }, data: { verifiedAt: new Date() } });
  await audit({ actorId: user.id, workspaceId: workspace.id, action: "domain.verified", target: d.hostname });
  return json({ domain: domainView(updated) });
});
