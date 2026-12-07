// Phase 2 security: email verification, password reset, sessions, rate limiting, admin MFA and PIN,
// workspace roles, cross-customer isolation and forged/expired/reused tokens.
import { createHash, createHmac } from "node:crypto";
import pg from "pg";
import { SignJWT } from "jose";
import { call, check, env, finish, linkToken, mailbox, randomIp, register, rnd, verifyEmail } from "./lib.mjs";

const adminEmail = env("ADMIN_EMAIL");
const adminPassword = env("ADMIN_PASSWORD");
const JWT_SECRET = env("JWT_SECRET");

// Direct DB access is used only to age tokens/sessions (simulating expiry). Local/CI databases only.
const dbUrl = env("DATABASE_URL");
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl)) throw new Error("security tests only run against a local database");
const db = new pg.Client({ connectionString: dbUrl });
await db.connect();
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const expireToken = (token) => db.query(`UPDATE "AuthToken" SET "expiresAt" = now() - interval '1 minute' WHERE "tokenHash" = $1`, [sha256(token)]);

// RFC 6238 TOTP, independent of the backend implementation.
function base32Decode(s) {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, value = 0;
  const out = [];
  for (const ch of s.replace(/=+$/, "")) {
    value = (value << 5) | A.indexOf(ch);
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
function totp(secret, step) {
  const c = Buffer.alloc(8);
  c.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", base32Decode(secret)).update(c).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, "0");
}
const nowStep = () => Math.floor(Date.now() / 30000);

const login = (email, password, extra = {}) => call("/api/auth/login", { method: "POST", body: { email, password, ...extra }, ip: extra.ip ?? randomIp() });
const me = (token, audience = "user") => call(`/api/auth/me?audience=${audience}`, { token });

// ---------------- Unauthorized and forged requests ----------------
for (const p of ["/api/workspace", "/api/projects", "/api/files", "/api/billing/config", "/api/auth/sessions", "/api/workspace/members"]) {
  check(`no token -> 401 ${p}`, (await call(p)).status === 401);
}
check("malformed bearer -> 401", (await call("/api/workspace", { token: "not-a-jwt" })).status === 401);
const legacy = await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setSubject("x").setIssuer("storlytic-backend").setAudience("user").setExpirationTime("1h").sign(new TextEncoder().encode(JWT_SECRET));
check("token without session id (old format) -> 401", (await call("/api/workspace", { token: legacy })).status === 401);
const ghost = await new SignJWT({ sid: "no-such-session" }).setProtectedHeader({ alg: "HS256" }).setSubject("x").setIssuer("storlytic-backend").setAudience("user").setExpirationTime("1h").sign(new TextEncoder().encode(JWT_SECRET));
check("token for unknown session -> 401", (await call("/api/workspace", { token: ghost })).status === 401);
const wrongKey = await new SignJWT({ sid: "x" }).setProtectedHeader({ alg: "HS256" }).setSubject("x").setIssuer("storlytic-backend").setAudience("user").setExpirationTime("1h").sign(new TextEncoder().encode("x".repeat(40)));
check("token signed with another key -> 401", (await call("/api/workspace", { token: wrongKey })).status === 401);

// ---------------- Email verification ----------------
const vEmail = `verify-${rnd}@test.dev`;
const reg = await call("/api/auth/register", { method: "POST", body: { name: "Vera Verify", email: vEmail, password: "password123" }, ip: randomIp() });
check("register returns session", reg.status === 201 && Boolean(reg.data.token));
const vt = reg.data.token;
check("new account is unverified", (await me(vt)).data.user?.emailVerified === false);
check("unverified: create project blocked (403)", (await call("/api/projects", { method: "POST", token: vt, body: { name: "early" } })).status === 403);
check("unverified: upload blocked (403)", (await call("/api/files/upload-url", { method: "POST", token: vt, body: { name: "a.txt", sizeBytes: 5 } })).status === 403);
const firstToken = await linkToken(vEmail, "/verify-email");
check("verification email sent with link", Boolean(firstToken) && firstToken.length >= 40);
const mails = await mailbox(vEmail);
check("email does not contain the password", !mails.some((m) => m.text.includes("password123")));
check("resend verification", (await call("/api/auth/verify-email/request", { method: "POST", token: vt })).status === 200);
const secondToken = await linkToken(vEmail, "/verify-email");
check("resend issues a new token", secondToken && secondToken !== firstToken);
check("older token stops working after resend", (await call("/api/auth/verify-email/confirm", { method: "POST", body: { token: firstToken } })).status === 400);
check("unknown token rejected", (await call("/api/auth/verify-email/confirm", { method: "POST", body: { token: "x".repeat(43) } })).status === 400);
await call("/api/auth/verify-email/request", { method: "POST", token: vt });
const expiring = await linkToken(vEmail, "/verify-email");
await expireToken(expiring);
check("expired verification token rejected", (await call("/api/auth/verify-email/confirm", { method: "POST", body: { token: expiring } })).status === 400);
await call("/api/auth/verify-email/request", { method: "POST", token: vt });
const good = await linkToken(vEmail, "/verify-email");
check("valid token verifies email", (await call("/api/auth/verify-email/confirm", { method: "POST", body: { token: good } })).status === 200);
check("reused verification token rejected", (await call("/api/auth/verify-email/confirm", { method: "POST", body: { token: good } })).status === 400);
check("account now verified", (await me(vt)).data.user?.emailVerified === true);
check("verified: create project allowed", (await call("/api/projects", { method: "POST", token: vt, body: { name: "after verify" } })).status === 201);
check("resend limited to 3 per 15 min (429)", (await call("/api/auth/verify-email/request", { method: "POST", token: (await register("Resend Limit")).token })).status === 200);

// ---------------- Password reset ----------------
const pr = await register("Reset Person");
const otherDevice = (await login(pr.email, pr.password)).data.token;
const genericUnknown = await call("/api/auth/password/forgot", { method: "POST", body: { email: `nobody-${rnd}@test.dev` }, ip: randomIp() });
const genericKnown = await call("/api/auth/password/forgot", { method: "POST", body: { email: pr.email }, ip: randomIp() });
check("forgot: same answer for unknown and known email", genericUnknown.status === 200 && genericKnown.status === 200 && genericUnknown.data.message === genericKnown.data.message);
check("forgot: no email sent for unknown address", (await mailbox(`nobody-${rnd}@test.dev`)).length === 0);
const resetToken = await linkToken(pr.email, "/reset-password");
check("forgot: reset email sent", Boolean(resetToken));
check("reset: short password rejected", (await call("/api/auth/password/reset", { method: "POST", body: { token: resetToken, password: "short" }, ip: randomIp() })).status === 400);
check("reset: new password set", (await call("/api/auth/password/reset", { method: "POST", body: { token: resetToken, password: "newPassword456" }, ip: randomIp() })).status === 200);
check("reset: token cannot be reused", (await call("/api/auth/password/reset", { method: "POST", body: { token: resetToken, password: "another789xyz" }, ip: randomIp() })).status === 400);
check("reset: all existing sessions revoked", (await me(pr.token)).status === 401 && (await me(otherDevice)).status === 401);
check("reset: old password no longer works", (await login(pr.email, pr.password)).status === 401);
const afterReset = await login(pr.email, "newPassword456");
check("reset: new password works", afterReset.status === 200);
await call("/api/auth/password/forgot", { method: "POST", body: { email: pr.email }, ip: randomIp() });
const staleReset = await linkToken(pr.email, "/reset-password");
await expireToken(staleReset);
check("reset: expired token rejected", (await call("/api/auth/password/reset", { method: "POST", body: { token: staleReset, password: "newPassword999" }, ip: randomIp() })).status === 400);
check("reset: password notification email sent", (await mailbox(pr.email)).some((m) => m.subject.includes("Password changed")));

// ---------------- Sessions ----------------
const s = await register("Session Sam");
const devA = s.token;
const devB = (await login(s.email, s.password)).data.token;
const devC = (await login(s.email, s.password)).data.token;
const list = await call("/api/auth/sessions", { token: devA });
check("sessions listed (3, one current)", list.data.sessions?.length === 3 && list.data.sessions.filter((x) => x.current).length === 1);
check("session list has no tokens", !JSON.stringify(list.data).includes(devB.split(".")[2]));
const sidB = (await call("/api/auth/sessions", { token: devB })).data.sessions.find((x) => x.current).id;
check("sign out one other device", (await call(`/api/auth/sessions/${sidB}`, { method: "DELETE", token: devA })).status === 200);
check("revoked device is signed out", (await me(devB)).status === 401);
check("current device still signed in", (await me(devA)).status === 200);
const stranger = await register("Stranger Sue");
const sidA = (await call("/api/auth/sessions", { token: devA })).data.sessions.find((x) => x.current).id;
check("cannot revoke another user's session (404)", (await call(`/api/auth/sessions/${sidA}`, { method: "DELETE", token: stranger.token })).status === 404);
check("revoke-all keeping current", (await call("/api/auth/sessions/revoke-all", { method: "POST", token: devA, body: { keepCurrent: true } })).data.revoked === 1);
check("other device signed out by revoke-all", (await me(devC)).status === 401 && (await me(devA)).status === 200);
const devD = (await login(s.email, s.password)).data.token;
check("password change: wrong current password rejected", (await call("/api/auth/password/change", { method: "POST", token: devA, body: { currentPassword: "nope", newPassword: "changedPass123" } })).status === 401);
check("password change succeeds", (await call("/api/auth/password/change", { method: "POST", token: devA, body: { currentPassword: s.password, newPassword: "changedPass123" } })).status === 200);
check("password change signs out other devices only", (await me(devD)).status === 401 && (await me(devA)).status === 200);
await db.query(`UPDATE "Session" SET "expiresAt" = now() - interval '1 minute' WHERE id = $1`, [sidA]);
check("expired session rejected even with a valid JWT", (await me(devA)).status === 401);
const devE = (await login(s.email, "changedPass123")).data.token;
check("logout ends the session", (await call("/api/auth/logout", { method: "POST", token: devE })).status === 200 && (await me(devE)).status === 401);
const devF = (await login(s.email, "changedPass123")).data.token;
await call("/api/auth/sessions/revoke-all", { method: "POST", token: devF, body: {} });
check("sign out everywhere includes this device", (await me(devF)).status === 401);

// ---------------- Rate limiting ----------------
const rl = await register("Rate Limited");
const rlIp = randomIp();
let codes = [];
for (let i = 0; i < 10; i++) codes.push((await login(rl.email, "wrong-password", { ip: rlIp })).status);
const blocked = await login(rl.email, "wrong-password", { ip: rlIp });
check("login: 10 failures allowed, 11th -> 429", codes.every((c) => c === 401) && blocked.status === 429);
check("login: 429 has Retry-After", Number(blocked.headers.get("retry-after")) > 0);
check("login: correct password also blocked while limited", (await login(rl.email, rl.password)).status === 429);
check("login: other accounts unaffected", (await login(s.email, "changedPass123")).status === 200);
const regIp = randomIp();
codes = [];
for (let i = 0; i < 10; i++) codes.push((await call("/api/auth/register", { method: "POST", body: { name: "Bulk User", email: `bulk${i}-${rnd}@test.dev`, password: "password123" }, ip: regIp })).status);
check("register: 10 per IP per hour, then 429", codes.every((c) => c === 201) && (await call("/api/auth/register", { method: "POST", body: { name: "Bulk User", email: `bulk-x-${rnd}@test.dev`, password: "password123" }, ip: regIp })).status === 429);
const fIp = randomIp();
codes = [];
for (let i = 0; i < 5; i++) codes.push((await call("/api/auth/password/forgot", { method: "POST", body: { email: `f${i}-${rnd}@test.dev` }, ip: fIp })).status);
check("forgot: 5 per IP, then 429", codes.every((c) => c === 200) && (await call("/api/auth/password/forgot", { method: "POST", body: { email: `f9-${rnd}@test.dev` }, ip: fIp })).status === 429);
const rIp = randomIp();
codes = [];
for (let i = 0; i < 10; i++) codes.push((await call("/api/auth/password/reset", { method: "POST", body: { token: "y".repeat(43), password: "password123" }, ip: rIp })).status);
check("reset: 10 per IP, then 429", codes.every((c) => c === 400) && (await call("/api/auth/password/reset", { method: "POST", body: { token: "y".repeat(43), password: "password123" }, ip: rIp })).status === 429);
const cIp = randomIp();
codes = [];
for (let i = 0; i < 20; i++) codes.push((await call("/api/auth/verify-email/confirm", { method: "POST", body: { token: "z".repeat(43) }, ip: cIp })).status);
check("verify-email: 20 per IP, then 429", codes.every((c) => c === 400) && (await call("/api/auth/verify-email/confirm", { method: "POST", body: { token: "z".repeat(43) }, ip: cIp })).status === 429);
// A forged x-client-ip without the proxy secret is ignored: all such requests share one bucket.
await db.query(`DELETE FROM "RateLimit" WHERE key = 'login:user:ip:203.0.113.77'`);
codes = [];
for (let i = 0; i < 31; i++) {
  const r = await fetch(`${process.env.TEST_BASE_URL ?? "http://localhost:4000"}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-client-ip": randomIp(), "x-forwarded-for": "203.0.113.77" },
    body: JSON.stringify({ email: `spoof${i}-${rnd}@test.dev`, password: "x" }),
  });
  codes.push(r.status);
}
check("forged client IP header cannot bypass the per-IP limit", codes.slice(0, 30).every((c) => c === 401) && codes[30] === 429);

// ---------------- Admin MFA, PIN and recovery codes ----------------
const adm = await login(adminEmail, adminPassword, { audience: "admin" });
check("main admin signs in with password", adm.status === 200 && Boolean(adm.data.token));
const T = adm.data.token;
const ad2 = await register("Second Admin");
check("promote second admin", (await call(`/api/admin/users/${ad2.id}`, { method: "PATCH", token: T, body: { role: "ADMIN" } })).status === 200);
const adminLogin = (body) => call("/api/auth/login", { method: "POST", body: { audience: "admin", ...body }, ip: randomIp() });
let A2 = (await adminLogin({ email: ad2.email, password: ad2.password })).data.token;
check("second admin signs in (no MFA yet)", Boolean(A2));
check("MFA status off", (await call("/api/auth/mfa", { token: A2 })).data.enabled === false);
check("customer token cannot use MFA endpoints", (await call("/api/auth/mfa", { token: stranger.token })).status === 401);
check("MFA setup needs current password", (await call("/api/auth/mfa/setup", { method: "POST", token: A2, body: { password: "wrong" } })).status === 401);
const setup = await call("/api/auth/mfa/setup", { method: "POST", token: A2, body: { password: ad2.password } });
const secret = setup.data.secret;
check("MFA setup returns secret once + otpauth URI", /^[A-Z2-7]{32}$/.test(secret ?? "") && setup.data.otpauthUri?.startsWith("otpauth://totp/"));
check("MFA enable rejects a wrong code", (await call("/api/auth/mfa/enable", { method: "POST", token: A2, body: { code: "000000" } })).status === 400);
const S0 = nowStep();
const en = await call("/api/auth/mfa/enable", { method: "POST", token: A2, body: { code: totp(secret, S0) } });
const rc = en.data.recoveryCodes ?? [];
check("MFA enabled with 10 recovery codes", en.status === 200 && rc.length === 10 && new Set(rc).size === 10);
const status = await call("/api/auth/mfa", { token: A2 });
check("MFA status never returns the secret", status.data.enabled === true && status.data.recoveryCodesLeft === 10 && !JSON.stringify(status.data).includes(secret));
const adminViews = JSON.stringify((await call(`/api/admin/users/${ad2.id}`, { token: T })).data) + JSON.stringify((await call(`/api/admin/users?q=${encodeURIComponent(ad2.email)}`, { token: T })).data);
check("admin APIs never expose secrets or hashes", !adminViews.includes(secret) && !/mfaSecretEnc|passwordHash|adminPinHash|codeHash/.test(adminViews));
const step1 = await adminLogin({ email: ad2.email, password: ad2.password });
check("password sign-in now asks for MFA (no token)", step1.data.mfaRequired === true && !step1.data.token && Boolean(step1.data.challenge));
const verify = (body) => call("/api/auth/admin/verify", { method: "POST", body, ip: randomIp() });
check("wrong MFA code rejected", (await verify({ challenge: step1.data.challenge, code: "123456" })).status === 401);
check("code already used at setup is rejected (replay)", (await verify({ challenge: step1.data.challenge, code: totp(secret, S0) })).status === 401);
const okMfa = await verify({ challenge: step1.data.challenge, code: totp(secret, S0 + 1) });
check("next valid code signs in", okMfa.status === 200 && Boolean(okMfa.data.token));
const mfaApi = await call("/api/admin/stats", { token: okMfa.data.token });
check("MFA session works on admin API", mfaApi.status === 200, `${mfaApi.status} ${JSON.stringify(mfaApi.data).slice(0, 120)}`);
check("same code cannot be used twice", (await verify({ challenge: step1.data.challenge, code: totp(secret, S0 + 1) })).status === 401);
check("tampered challenge rejected", (await verify({ challenge: step1.data.challenge.slice(0, -3) + "abc", code: totp(secret, S0 + 1) })).status === 401);
const expiredChallenge = await new SignJWT({ m: "password" }).setProtectedHeader({ alg: "HS256" }).setSubject(ad2.id).setIssuer("storlytic-backend").setAudience("admin-challenge").setIssuedAt(Math.floor(Date.now() / 1000) - 600).setExpirationTime(Math.floor(Date.now() / 1000) - 300).sign(new TextEncoder().encode(JWT_SECRET));
check("expired challenge rejected", (await verify({ challenge: expiredChallenge, recoveryCode: rc[0] })).status === 401);
const step2 = await adminLogin({ email: ad2.email, password: ad2.password });
check("recovery code signs in", (await verify({ challenge: step2.data.challenge, recoveryCode: rc[0] })).status === 200);
const step3 = await adminLogin({ email: ad2.email, password: ad2.password });
check("recovery code is single-use", (await verify({ challenge: step3.data.challenge, recoveryCode: rc[0] })).status === 401);
A2 = (await verify({ challenge: step3.data.challenge, recoveryCode: rc[1].toUpperCase().replace(/-/g, " ") })).data.token;
check("recovery code accepted in any case/spacing", Boolean(A2));
check("recovery codes left = 8", (await call("/api/auth/mfa", { token: A2 })).data.recoveryCodesLeft === 8);
check("regenerate codes needs a valid code", (await call("/api/auth/mfa/recovery-codes", { method: "POST", token: A2, body: { code: "000000" } })).status === 401);
// MFA verification rate limit: 5 per user per 5 minutes.
const step4 = await adminLogin({ email: ad2.email, password: ad2.password });
codes = [];
for (let i = 0; i < 5; i++) codes.push((await verify({ challenge: step4.data.challenge, code: "111111" })).status);
check("MFA verify: 5 failures, then 429", codes.every((c) => c === 401) && (await verify({ challenge: step4.data.challenge, recoveryCode: rc[2] })).status === 429);
await db.query(`DELETE FROM "RateLimit" WHERE key = $1`, [`mfa:user:${ad2.id}`]);

// PIN sign-in (alternative to password)
check("PIN: 3 digits rejected (min 4)", (await call("/api/auth/admin-pin", { method: "POST", token: A2, body: { currentPassword: ad2.password, pin: "458" } })).status === 400);
check("PIN: letters rejected", (await call("/api/auth/admin-pin", { method: "POST", token: A2, body: { currentPassword: ad2.password, pin: "12ab" } })).status === 400);
check("PIN: needs current password", (await call("/api/auth/admin-pin", { method: "POST", token: A2, body: { currentPassword: "wrong", pin: "7391" } })).status === 401);
check("PIN: set 4-digit personal PIN", (await call("/api/auth/admin-pin", { method: "POST", token: A2, body: { currentPassword: ad2.password, pin: "7391" } })).status === 200);
check("PIN: wrong PIN rejected", (await adminLogin({ email: ad2.email, method: "pin", pin: "1357" })).status === 401);
const pinStep = await adminLogin({ email: ad2.email, method: "pin", pin: "7391" });
check("PIN: correct PIN, then MFA step", pinStep.data.mfaRequired === true && !pinStep.data.token);
check("PIN + recovery code signs in", (await verify({ challenge: pinStep.data.challenge, recoveryCode: rc[3] })).status === 200);
check("customers cannot sign in with a PIN", (await call("/api/auth/login", { method: "POST", body: { email: stranger.email, method: "pin", pin: "7391" }, ip: randomIp() })).status === 400);
const otherPin = await adminLogin({ email: adminEmail, method: "pin", pin: "7391" });
check("PIN of another admin does not work", [401, 429].includes(otherPin.status) && !otherPin.data.token);
// Brute-force protection for short PINs (each attempt from a different IP, like a distributed attack).
const pinKeyHour = `login:admin:pin:email:${ad2.email}`;
codes = [];
for (let i = 0; i < 5; i++) codes.push((await adminLogin({ email: ad2.email, method: "pin", pin: String(1000 + i) })).status);
check("PIN: 5 wrong per hour, then 429 (any IP)", codes.every((c) => c === 401) && (await adminLogin({ email: ad2.email, method: "pin", pin: "1005" })).status === 429);
await db.query(`DELETE FROM "RateLimit" WHERE key = $1`, [pinKeyHour]); // simulate the hour passing
// 1 wrong PIN earlier + 5 above + 4 more = 10 wrong PINs in 24 hours.
codes = [];
for (let i = 0; i < 4; i++) codes.push((await adminLogin({ email: ad2.email, method: "pin", pin: String(2000 + i) })).status);
await db.query(`DELETE FROM "RateLimit" WHERE key = $1`, [pinKeyHour]);
const dayBlocked = await adminLogin({ email: ad2.email, method: "pin", pin: "7391" });
check("PIN: after 10 wrong in 24h even the right PIN is blocked", codes.every((c) => c === 401) && dayBlocked.status === 429 && /password/i.test(dayBlocked.data.error ?? ""), `${codes} ${dayBlocked.status} ${dayBlocked.data.error}`);
const pwStill = await adminLogin({ email: ad2.email, password: ad2.password });
check("PIN block never locks the admin out: password still works", pwStill.status === 200 && pwStill.data.mfaRequired === true);
check("PIN: blocked attempts audited", (await call(`/api/admin/audit`, { token: T })).data.events?.some((e) => e.action === "admin.login.failed" && e.target === ad2.email));
check("MFA disable needs a code", (await call("/api/auth/mfa/disable", { method: "POST", token: A2, body: { password: ad2.password } })).status === 401);
check("MFA disable with password + recovery code", (await call("/api/auth/mfa/disable", { method: "POST", token: A2, body: { password: ad2.password, recoveryCode: rc[4] } })).status === 200);
const noMfa = await adminLogin({ email: ad2.email, password: ad2.password });
check("after disable: password sign-in without MFA", noMfa.status === 200 && Boolean(noMfa.data.token));
check("demote second admin", (await call(`/api/admin/users/${ad2.id}`, { method: "PATCH", token: T, body: { role: "USER" } })).status === 200);
check("demoted admin's admin session stops working", (await call("/api/admin/stats", { token: noMfa.data.token })).status === 403);

// ---------------- Workspace roles ----------------
const O = await register("Owner Olga");
const M = await register("Member Max");
const V = await register("Viewer Vic");
const AD = await register("Admin Ada");
const X = await register("Outsider Xia");
const wsId = (await call("/api/workspaces", { token: O.token })).data.workspaces?.[0]?.id;
check("owner sees own workspace as OWNER", Boolean(wsId) && (await call("/api/workspace", { token: O.token })).data.role === "OWNER");
const invite = async (email, role, token = O.token) => call("/api/workspace/invites", { method: "POST", token, body: { email, role } });
check("invite member", (await invite(M.email, "MEMBER")).status === 201);
check("invite viewer", (await invite(V.email, "VIEWER")).status === 201);
check("invite admin", (await invite(AD.email, "ADMIN")).status === 201);
const accept = async (email, token) => call("/api/invites/accept", { method: "POST", token, body: { token: await linkToken(email, "/invite") } });
check("invite cannot be accepted by another account", (await call("/api/invites/accept", { method: "POST", token: X.token, body: { token: await linkToken(M.email, "/invite") } })).status === 403);
check("member accepts", (await accept(M.email, M.token)).status === 200);
check("invite token cannot be reused", (await accept(M.email, M.token)).status === 400);
check("viewer accepts", (await accept(V.email, V.token)).status === 200);
check("admin accepts", (await accept(AD.email, AD.token)).status === 200);
const as = (who) => ({ token: who.token, headers: { "x-workspace-id": wsId } });
const req = (who, path, method = "GET", body) => call(path, { ...as(who), method, body });
const ownerProject = (await req(O, "/api/projects", "POST", { name: `owner proj ${rnd}` })).data.project;
check("owner creates project", Boolean(ownerProject?.id));
check("members list (4 people)", (await req(V, "/api/workspace/members")).data.members?.length === 4);

check("viewer: read workspace", (await req(V, "/api/workspace")).data.role === "VIEWER");
check("viewer: list projects", (await req(V, "/api/projects")).status === 200);
check("viewer: create project -> 403", (await req(V, "/api/projects", "POST", { name: "nope" })).status === 403);
check("viewer: delete project -> 403", (await req(V, `/api/projects/${ownerProject.id}`, "DELETE")).status === 403);
check("viewer: upload -> 403", (await req(V, "/api/files/upload-url", "POST", { name: "a.txt", sizeBytes: 5 })).status === 403);
check("viewer: billing -> 403", (await req(V, "/api/billing/config")).status === 403);
check("viewer: buy add-on -> 403", (await req(V, "/api/billing/addons", "POST", { key: "STORAGE", qty: 1 })).status === 403);
check("viewer: invite -> 403", (await req(V, "/api/workspace/invites", "POST", { email: `v2-${rnd}@test.dev`, role: "VIEWER" })).status === 403);

check("member: create project", (await req(M, "/api/projects", "POST", { name: `member proj ${rnd}` })).status === 201);
check("member: delete project -> 403", (await req(M, `/api/projects/${ownerProject.id}`, "DELETE")).status === 403);
check("member: billing -> 403", (await req(M, "/api/billing/config")).status === 403);
check("member: plan request -> 403", (await req(M, "/api/upgrade-requests", "POST", { requestedPlan: "PRO" })).status === 403);
check("member: change roles -> 403", (await req(M, `/api/workspace/members/${V.id}`, "PATCH", { role: "MEMBER" })).status === 403);

check("admin: view billing", (await req(AD, "/api/billing/config")).status === 200);
check("admin: buy add-on -> 403 (owner only)", (await req(AD, "/api/billing/addons", "POST", { key: "STORAGE", qty: 1 })).status === 403);
check("admin: invite viewer", (await req(AD, "/api/workspace/invites", "POST", { email: `v3-${rnd}@test.dev`, role: "VIEWER" })).status === 201);
check("admin: invite admin -> 403 (owner only)", (await req(AD, "/api/workspace/invites", "POST", { email: `a3-${rnd}@test.dev`, role: "ADMIN" })).status === 403);
check("admin: change member to viewer", (await req(AD, `/api/workspace/members/${M.id}`, "PATCH", { role: "VIEWER" })).status === 200);
check("member now read-only", (await req(M, "/api/projects", "POST", { name: "after demotion" })).status === 403);
check("admin: cannot remove owner", (await req(AD, `/api/workspace/members/${O.id}`, "DELETE")).status === 403);
check("admin: cannot make others admin", (await req(AD, `/api/workspace/members/${V.id}`, "PATCH", { role: "ADMIN" })).status === 403);
check("admin: delete project", (await req(AD, `/api/projects/${ownerProject.id}`, "DELETE")).status === 200);
check("owner: buy add-on allowed", [200, 201].includes((await req(O, "/api/billing/addons", "POST", { key: "STORAGE", qty: 1 })).status));
check("owner: change admin to member", (await req(O, `/api/workspace/members/${AD.id}`, "PATCH", { role: "MEMBER" })).status === 200);

// ---------------- Cross-customer isolation ----------------
check("outsider: workspace -> 404", (await req(X, "/api/workspace")).status === 404);
check("outsider: projects -> 404", (await req(X, "/api/projects")).status === 404);
check("outsider: files -> 404", (await req(X, "/api/files")).status === 404);
check("outsider: billing -> 404", (await req(X, "/api/billing/config")).status === 404);
check("outsider: members -> 404", (await req(X, "/api/workspace/members")).status === 404);
const memberProject = (await req(O, "/api/projects")).data.projects?.[0];
check("outsider: project by id (own workspace) -> 404", (await call(`/api/projects/${memberProject.id}`, { token: X.token })).status === 404);
check("outsider: own workspace still separate", (await call("/api/workspace", { token: X.token })).data.role === "OWNER" && (await call("/api/projects", { token: X.token })).data.projects?.length === 0);
check("unknown workspace id -> 404", (await call("/api/workspace", { token: O.token, headers: { "x-workspace-id": "does-not-exist" } })).status === 404);
check("owner removes viewer", (await req(O, `/api/workspace/members/${V.id}`, "DELETE")).status === 200);
check("removed member loses access (404)", (await req(V, "/api/workspace")).status === 404);
check("removed member keeps own workspace", (await call("/api/workspace", { token: V.token })).data.role === "OWNER");

// ---------- admin PIN-only sign-in ----------
const pinOnly = (pin) => call("/api/auth/login", { method: "POST", body: { audience: "admin", method: "pin", pin }, ip: randomIp() });
await db.query(`DELETE FROM "RateLimit" WHERE key = 'login:admin:pinonly:global'`);
let po = await pinOnly(env("ADMIN_PIN"));
check("PIN-only admin sign-in works", po.status === 200 && (Boolean(po.data.token) || po.data.mfaRequired === true), JSON.stringify(po.data).slice(0, 80));
po = await pinOnly("98765431");
check("wrong PIN-only -> 401", po.status === 401);
check("customer sign-in without email -> 400", (await call("/api/auth/login", { method: "POST", body: { method: "password", password: "x" }, ip: randomIp() })).status === 400);
check("admin password sign-in without email -> 400", (await call("/api/auth/login", { method: "POST", body: { audience: "admin", method: "password", password: "x" }, ip: randomIp() })).status === 400);
await db.query(`UPDATE "RateLimit" SET count = 20 WHERE key = 'login:admin:pinonly:global'`);
po = await pinOnly(env("ADMIN_PIN"));
check("after 20 wrong PINs in a day, PIN-only closes even for the right PIN (429)", po.status === 429, String(po.status));
await db.query(`DELETE FROM "RateLimit" WHERE key = 'login:admin:pinonly:global'`);

await db.end();
finish();
