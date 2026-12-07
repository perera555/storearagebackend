import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { HttpError } from "./http";

/** AES-256-GCM with SECRETS_ENCRYPTION_KEY (32 bytes, base64). Format v1:iv:tag:data (base64url). The worker uses the same format. */
function key() {
  const raw = process.env.SECRETS_ENCRYPTION_KEY;
  const buf = raw ? Buffer.from(raw, "base64") : null;
  if (!buf || buf.length !== 32) throw new HttpError(503, "Environment variable storage is not configured");
  return buf;
}

export function seal(plain: string) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv, c.getAuthTag(), data].map((p) => (typeof p === "string" ? p : p.toString("base64url"))).join(":");
}

export function open(sealed: string) {
  const [v, iv, tag, data] = sealed.split(":");
  if (v !== "v1") throw new Error("unknown secret format");
  const d = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64url"));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(data, "base64url")), d.final()]).toString("utf8");
}
