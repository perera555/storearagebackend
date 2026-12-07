import { requireUser, requireWorkspace } from "@/lib/auth";
import { json, route } from "@/lib/http";
import { installUrl, signInstallState } from "@/lib/github";

export const POST = route(async (request: Request) => {
  const user = await requireUser(request);
  const workspace = await requireWorkspace(request, user, "members:manage");
  return json({ url: installUrl(await signInstallState(user.id, workspace.id)) });
});
