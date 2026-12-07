import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** URL-safe random token (256 bits by default). */
export const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");

export function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * The real client IP. Browsers never call this API directly: the user and admin apps
 * call it server-side and forward the visitor's IP in `x-client-ip`, signed by the
 * shared PROXY_SECRET. Without a valid secret the header is ignored (it could be forged)
 * and the connecting IP is used instead.
 */
export function clientIp(request: Request): string {
  const secret = process.env.PROXY_SECRET;
  const given = request.headers.get("x-proxy-secret");
  const forwarded = request.headers.get("x-client-ip");
  if (secret && given && forwarded && safeEqual(given, secret)) return forwarded.slice(0, 64);
  const xff = request.headers.get("x-forwarded-for");
  return (xff?.split(",")[0]?.trim() || request.headers.get("x-real-ip") || "unknown").slice(0, 64);
}

export function clientAgent(request: Request): string | null {
  const ua = request.headers.get("x-client-user-agent") ?? request.headers.get("user-agent");
  return ua ? ua.slice(0, 300) : null;
}
