import { publicUser, requireUser, requireWorkspace } from "@/lib/auth";
import { workspaceSummary } from "@/lib/entitlements";
import { json, route } from "@/lib/http";

export const GET = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "workspace:read");
  return json({ user: publicUser(user), role: workspace.memberRole, ...(await workspaceSummary(workspace)) });
});
