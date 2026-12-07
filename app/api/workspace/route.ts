import { publicUser, requireUser, requireWorkspace } from "@/lib/auth";
import { workspaceSummary } from "@/lib/entitlements";
import { json, route } from "@/lib/http";

export const GET = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(user.id);
  return json({ user: publicUser(user), ...(await workspaceSummary(workspace)) });
});
