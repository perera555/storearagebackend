// File storage against the real Vercel Blob store: presigned upload/download, quotas, isolation, delete.
import { call, check, finish, rnd } from "./lib.mjs";

const reg = async (n) => (await call("/api/auth/register", { method: "POST", body: { name: `${n} Files`, email: `${n}-${rnd}@test.dev`, password: "password123" } })).data.token;
const ta = await reg("dana"), tb = await reg("evan");

const content = "hello storlytic " + "x".repeat(2000);
const size = Buffer.byteLength(content);
const up = await call("/api/files/upload-url", { method: "POST", token: ta, body: { name: "notes.txt", sizeBytes: size, contentType: "text/plain" } });
check("upload-url issued", up.status === 200 && up.data.uploadUrl?.startsWith("https://"), up.data.error ?? "");

const put = await fetch(up.data.uploadUrl, { method: "PUT", body: content, headers: { "Content-Type": "text/plain" } });
check("browser-style PUT to presigned URL", put.ok, `${put.status} ${put.ok ? "" : (await put.text()).slice(0, 200)}`);

const comp = await call("/api/files/complete", { method: "POST", token: ta, body: { pathname: up.data.pathname, name: "notes.txt" } });
check("complete records file", comp.status === 201 && comp.data.file?.sizeBytes === size, JSON.stringify(comp.data));
check("complete is idempotent", (await call("/api/files/complete", { method: "POST", token: ta, body: { pathname: up.data.pathname, name: "notes.txt" } })).status === 200);

const list = await call("/api/files", { token: ta });
check("list shows file", list.data.files?.length === 1 && list.data.enabled === true);
const ws = await call("/api/workspace", { token: ta });
check("storage meter counts bytes", ws.data.usage?.storage.used > 0 && ws.data.usage?.files === 1, `${ws.data.usage?.storage.used} GB`);

const dl = await call(`/api/files/${comp.data.file.id}`, { token: ta });
const got = await fetch(dl.data.url);
check("signed download returns content", got.ok && (await got.text()) === content);

check("evan cannot download dana's file", (await call(`/api/files/${comp.data.file.id}`, { token: tb })).status === 404);
check("evan cannot claim dana's path", (await call("/api/files/complete", { method: "POST", token: tb, body: { pathname: up.data.pathname, name: "x" } })).status === 403);
check("over-quota upload rejected", (await call("/api/files/upload-url", { method: "POST", token: ta, body: { name: "big.bin", sizeBytes: 11 * 1024 ** 3 } })).status === 413);
check(".exe blocked", (await call("/api/files/upload-url", { method: "POST", token: ta, body: { name: "virus.exe", sizeBytes: 10 } })).status === 400);
check("unauthenticated blocked", (await call("/api/files")).status === 401);

// Size mismatch: uploading more bytes than declared must fail at the storage edge.
const up2 = await call("/api/files/upload-url", { method: "POST", token: ta, body: { name: "small.txt", sizeBytes: 10, contentType: "text/plain" } });
const put2 = await fetch(up2.data.uploadUrl, { method: "PUT", body: "this is definitely more than ten bytes", headers: { "Content-Type": "text/plain" } });
check("oversized body rejected by presigned URL", !put2.ok, String(put2.status));

check("delete file", (await call(`/api/files/${comp.data.file.id}`, { method: "DELETE", token: ta })).status === 200);
const after = await fetch(dl.data.url);
check("deleted object no longer downloadable", !after.ok, String(after.status));
const ws2 = await call("/api/workspace", { token: ta });
check("storage meter back to 0", ws2.data.usage?.storage.used === 0);

finish();
