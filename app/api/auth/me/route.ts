import { publicUser, requireUser } from "@/lib/auth";
import { json, route } from "@/lib/http";

export const GET = route(async (request: Request) => {
  const aud = new URL(request.url).searchParams.get("audience") === "admin" ? "admin" : "user";
  const user = await requireUser(request, aud);
  return json({ user: publicUser(user) });
});
