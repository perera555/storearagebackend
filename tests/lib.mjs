// Shared helpers for the API test suites. Tests talk to a running backend over HTTP.
export const BASE = (process.env.TEST_BASE_URL ?? "http://localhost:4000").replace(/\/$/, "");

let fails = 0;
export function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name} ${extra}`);
  if (!cond) fails++;
}

export async function call(path, { method = "GET", body, token } = {}) {
  const r = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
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
