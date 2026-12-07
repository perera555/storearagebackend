// Runs the API test suites against a running backend.
// Usage: npm test   (start the backend first: npm run dev, or npm run build && npm start)
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import dotenv from "dotenv";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Same env files the backend reads locally; CI passes everything as real env vars.
dotenv.config({ path: [path.join(root, ".env.local"), path.join(root, ".env")], quiet: true });

const base = process.env.TEST_BASE_URL ?? "http://localhost:4000";
const host = new URL(base).hostname;
// The suites create users, files and billing events. Never point them at production.
if (!["localhost", "127.0.0.1", "::1"].includes(host) && process.env.TEST_ALLOW_REMOTE !== "1") {
  console.error(`Refusing to run against ${base}: tests create records. Use a local or disposable backend.`);
  process.exit(2);
}
if (process.env.PADDLE_PRICE_ADDON_BUILD) {
  console.error("Unset PADDLE_PRICE_ADDON_BUILD: the suites use the BUILD add-on to test the manual (admin-approval) path.");
  process.exit(2);
}

// Wait for the backend to answer.
for (let i = 0; ; i++) {
  try {
    if ((await fetch(base + "/api/health")).ok) break;
  } catch {}
  if (i > 60) {
    console.error(`Backend not reachable at ${base}`);
    process.exit(2);
  }
  await new Promise((r) => setTimeout(r, 1000));
}

const suites = [
  { file: "api.test.mjs", name: "Accounts, workspaces, plans, grants, add-ons, admin" },
  { file: "billing-webhook.test.mjs", name: "Paddle webhook (simulated signed events)" },
  {
    file: "storage.test.mjs",
    name: "File storage (real Vercel Blob store)",
    skip: !process.env.BLOB_READ_WRITE_TOKEN && "BLOB_READ_WRITE_TOKEN not set",
  },
];

let failed = 0;
for (const s of suites) {
  console.log(`\n=== ${s.name} (${s.file})`);
  if (s.skip) {
    console.log(`SKIPPED: ${s.skip}`);
    continue;
  }
  const r = spawnSync(process.execPath, [path.join(root, "tests", s.file)], { stdio: "inherit", env: process.env });
  if (r.status !== 0) failed++;
}
console.log(failed ? `\n${failed} suite(s) failed` : "\nAll suites passed");
process.exit(failed ? 1 : 0);
