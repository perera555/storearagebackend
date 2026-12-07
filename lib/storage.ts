import { randomBytes } from "node:crypto";
import { del, head, issueSignedToken, presignUrl } from "@vercel/blob";
import { HttpError } from "./http";

// Private Vercel Blob store. Browsers only ever receive short-lived presigned URLs
// scoped to a single pathname; the read-write token never leaves the server.

export const MAX_FILE_BYTES = 500 * 1024 * 1024; // 500 MB per file
const UPLOAD_URL_TTL_MS = 10 * 60 * 1000;
const DOWNLOAD_URL_TTL_MS = 5 * 60 * 1000;

const BLOCKED_EXTENSIONS = new Set([
  "exe", "msi", "bat", "cmd", "com", "scr", "ps1", "vbs", "jar", "apk", "dll", "sh", "app", "dmg", "iso",
]);

export function storageConfigured() {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN);
}

function requireStorage() {
  if (!storageConfigured()) throw new HttpError(503, "File storage is not configured");
}

export function sanitizeFileName(name: string) {
  const base = name.split(/[\\/]/).pop() ?? "file";
  const cleaned = base.normalize("NFKD").replace(/[^\w.\- ]+/g, "").replace(/\s+/g, "-").slice(0, 120);
  return cleaned.replace(/^\.+/, "") || "file";
}

export function assertAllowedFile(name: string) {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  if (BLOCKED_EXTENSIONS.has(ext)) throw new HttpError(400, `.${ext} files are not allowed`);
}

export const workspacePrefix = (workspaceId: string) => `ws/${workspaceId}/`;

export function newPathname(workspaceId: string, fileName: string) {
  return `${workspacePrefix(workspaceId)}${randomBytes(8).toString("hex")}/${fileName}`;
}

/** Presigned PUT limited to one exact pathname and size, valid for 10 minutes. */
export async function createUploadUrl(pathname: string, sizeBytes: number, contentType: string) {
  requireStorage();
  const validUntil = Date.now() + UPLOAD_URL_TTL_MS;
  const signed = await issueSignedToken({
    pathname,
    operations: ["put"],
    validUntil,
    maximumSizeInBytes: sizeBytes,
  });
  const { presignedUrl } = await presignUrl(signed, {
    operation: "put",
    pathname,
    access: "private",
    validUntil,
    maximumSizeInBytes: sizeBytes,
    allowOverwrite: false,
  });
  return { uploadUrl: presignedUrl, contentType, expiresAt: new Date(validUntil) };
}

/** Real size of an uploaded object, or null if it does not exist. */
export async function statObject(pathname: string) {
  requireStorage();
  try {
    const info = await head(pathname);
    return { size: info.size, contentType: info.contentType };
  } catch {
    return null;
  }
}

export async function createDownloadUrl(pathname: string) {
  requireStorage();
  const validUntil = Date.now() + DOWNLOAD_URL_TTL_MS;
  const signed = await issueSignedToken({ pathname, operations: ["get"], validUntil });
  // Bypass the CDN cache so deleted or replaced files are never served from a stale copy.
  const { presignedUrl } = await presignUrl(signed, { operation: "get", pathname, access: "private", validUntil, useCache: false });
  return presignedUrl;
}

export async function deleteObject(pathname: string) {
  requireStorage();
  await del(pathname);
}
