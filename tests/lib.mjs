// Shared helpers for the API test suites. Tests talk to a running backend over HTTP.
export const BASE = (process.env.TEST_BASE_URL ?? "http://localhost:4000").replace(/\/$/, "");

let fails = 0;
export function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name} ${extra}`);
  if (!cond) fails++;
}

export const randomIp = () => `10.${(Math.random() * 255) | 0}.${(Math.random() * 255) | 0}.${(Math.random() * 255) | 0}`;
// Each test process acts as one visitor IP, forwarded the same way the user/admin apps do it.
const PROCESS_IP = randomIp();

export async function call(path, { method = "GET", body, token, ip = PROCESS_IP, headers = {} } = {}) {
  const proxy = process.env.PROXY_SECRET ? { "x-proxy-secret": process.env.PROXY_SECRET, "x-client-ip": ip } : {};
  const r = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json", ...proxy, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, data: await r.json().catch(() => ({})), headers: r.headers };
}

/** Emails captured by the backend's test mailbox (ENABLE_TEST_MAILBOX=1), newest first. */
export async function mailbox(email) {
  const r = await call(`/api/internal/test-mailbox?to=${encodeURIComponent(email)}`, { headers: { "x-internal-key": env("INTERNAL_API_KEY") } });
  return r.data.mails ?? [];
}

/** The token from the newest email to `email` containing a link to `path` (e.g. "/verify-email"). */
export async function linkToken(email, path) {
  for (const m of await mailbox(email)) {
    const i = m.text.indexOf(`${path}?token=`);
    const match = i >= 0 ? [null, m.text.slice(i + path.length + 7).split(/[\s&]/)[0]] : null;
    if (match) return decodeURIComponent(match[1]);
  }
  return null;
}

export async function verifyEmail(email) {
  const token = await linkToken(email, "/verify-email");
  return call("/api/auth/verify-email/confirm", { method: "POST", body: { token } });
}

/** Registers a customer from a fresh IP and confirms their email. */
export async function register(name, email = `${name.toLowerCase().replace(/\W/g, "")}-${rnd}-${Math.random().toString(36).slice(2, 6)}@test.dev`, password = "password123") {
  const r = await call("/api/auth/register", { method: "POST", body: { name, email, password }, ip: randomIp() });
  if (r.status !== 201) throw new Error(`register ${email} failed: ${r.status} ${JSON.stringify(r.data)}`);
  await verifyEmail(email);
  return { token: r.data.token, email, password, id: r.data.user.id };
}

export function env(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing environment variable ${name} (see tests/README.md)`);
  return v;
}

export const rnd = Math.random().toString(36).slice(2, 8);

export function finish() {
  console.log(fails ? `\n${fails} FAILED` : "\nALL PASSED");
  process.exit(fails ? 1 : 0);
}
