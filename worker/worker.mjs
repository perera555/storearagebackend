// STORLYTIC build worker. Claims QUEUED deployments from Postgres (FOR UPDATE SKIP LOCKED, so several workers
// can run side by side), fetches the source, builds it in an isolated container, stores the output under
// SITES_DIR/<deploymentId> and marks the deployment READY only after the result has been checked.
import { cpSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createWriteStream } from "node:fs";
import { spawnSync } from "node:child_process";
import { GITHUB_API, LogWriter, SERVER_FRAMEWORKS, SITES_DIR, env, installationToken, pool, projectEnv, q, urlFor } from "./lib.mjs";
import { LIMITS, MODE, run, serve, waitForHttp } from "./runner.mjs";

const WORKER_ID = `${hostname()}-${process.pid}`;
const WORK_DIR = env("WORK_DIR");
const CONCURRENCY = Number(process.env.WORKER_CONCURRENCY ?? 1);
const MAX_SOURCE_BYTES = 500 * 1024 * 1024;
const FIXTURES = path.join(import.meta.dirname, "fixtures");
let stopping = false;

const inside = (root, p) => {
  const r = path.resolve(root), x = path.resolve(p);
  return x === r || x.startsWith(r + path.sep);
};

class BuildError extends Error {}

async function claim() {
  const rows = await q(
    `UPDATE "Deployment" SET status = 'BUILDING', "startedAt" = now(), "workerId" = $1
     WHERE id = (SELECT id FROM "Deployment" WHERE status = 'QUEUED' ORDER BY "createdAt" FOR UPDATE SKIP LOCKED LIMIT 1)
     RETURNING *`,
    [WORKER_ID],
  );
  return rows[0] ?? null;
}

async function fetchSource(dep, project, dest, log) {
  mkdirSync(dest, { recursive: true });
  if (project.repoFullName.startsWith("local:")) {
    if (MODE !== "process") throw new BuildError("Local test sources are only available in development");
    const dir = path.join(FIXTURES, project.repoFullName.slice(6));
    if (!inside(FIXTURES, dir) || !existsSync(dir)) throw new BuildError("Test source not found");
    cpSync(dir, dest, { recursive: true });
    log.system(`Copied test source ${project.repoFullName}`);
    return;
  }
  if (project.gitStatus !== "CONNECTED") throw new BuildError(`GitHub connection needs attention: ${project.gitStatusReason ?? project.gitStatus}`);
  if (project.suspendedAt) throw new BuildError("GitHub access for this workspace is suspended");
  if (!/^\d+$/.test(project.repoId ?? "") || !/^[0-9a-f]{7,40}$/i.test(dep.commitSha ?? "")) throw new BuildError("Invalid repository or commit reference");
  const headers = { Accept: "application/vnd.github+json", "User-Agent": "storlytic-worker" };
  if (project.installationId) headers.Authorization = `token ${await installationToken(project.installationId, project.repoId)}`;
  log.system(`Cloning github.com/${project.repoFullName} (repository #${project.repoId}, branch ${dep.branch}, commit ${dep.commitSha.slice(0, 7)})`);
  // By immutable repository id + commit SHA: a rename, transfer or re-used name cannot change what is built.
  const res = await fetch(`${GITHUB_API}/repositories/${project.repoId}/tarball/${dep.commitSha}`, { headers });
  if (!res.ok) throw new BuildError(`Could not download the repository (GitHub answered ${res.status}). Check that STORLYTIC still has access.`);
  const file = path.join(path.dirname(dest), "source.tar.gz");
  let bytes = 0;
  const counter = new TransformStream({
    transform(chunk, ctl) {
      bytes += chunk.byteLength;
      if (bytes > MAX_SOURCE_BYTES) ctl.error(new BuildError("Repository is larger than 500 MB"));
      else ctl.enqueue(chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body.pipeThrough(counter)), createWriteStream(file));
  // Relative paths: GNU tar reads "C:\..." as a remote host on Windows dev machines.
  const tar = spawnSync("tar", ["-xzf", path.basename(file), "-C", path.basename(dest), "--strip-components=1", "--no-same-owner"], { cwd: path.dirname(dest), encoding: "utf8" });
  rmSync(file, { force: true });
  if (tar.status !== 0) throw new BuildError("Could not unpack the repository");
  log.system(`Downloaded ${(bytes / 1024 / 1024).toFixed(1)} MB`);
}

function diagnose(step, r) {
  if (r.canceled) return null;
  if (r.timedOut) return `The build took longer than ${Math.round(LIMITS.timeoutSec / 60)} minutes and was stopped.`;
  if (r.code === 137) return `The ${step} step ran out of memory (limit ${LIMITS.memory}).`;
  if (r.code === 127) return `The ${step} command was not found. Check the ${step} command in the project settings.`;
  return `The ${step} command failed with exit code ${r.code}. See the build logs above for the error.`;
}

async function build(dep) {
  const log = new LogWriter(dep.id);
  const started = Date.now();
  const work = path.join(WORK_DIR, dep.id);
  const src = path.join(work, "src");
  const cfg = dep.config;
  const cancelled = async () => {
    const r = await q(`SELECT "cancelRequested" FROM "Deployment" WHERE id = $1`, [dep.id]);
    return !r.length || r[0].cancelRequested;
  };
  try {
    const [project] = await q(
      `SELECT p.*, g."installationId", g."suspendedAt" FROM "Project" p LEFT JOIN "GitInstallation" g ON g."workspaceId" = p."workspaceId" WHERE p.id = $1`,
      [dep.projectId],
    );
    if (!project) throw new BuildError("Project was deleted");
    log.system(`Build started on ${MODE === "docker" ? "an isolated container" : "the local development runner"} · Node.js ${cfg.nodeVersion} · limits ${LIMITS.cpus} CPU, ${LIMITS.memory} RAM, ${LIMITS.timeoutSec / 60} min`);
    await fetchSource(dep, project, src, log);

    const appDir = path.join(src, cfg.rootDirectory || "");
    if (!inside(src, appDir) || !existsSync(appDir)) throw new BuildError(`Root directory "${cfg.rootDirectory}" does not exist in the repository.`);
    const target = dep.target;
    const vars = { ...(await projectEnv(project.id, target)), CI: "1", STORLYTIC: "1", STORLYTIC_ENV: target.toLowerCase(), STORLYTIC_URL: urlFor(dep.alias) };
    const deadline = started + LIMITS.timeoutSec * 1000;

    for (const [step, cmd] of [["install", cfg.installCommand], ["build", cfg.buildCommand]]) {
      if (!cmd) continue;
      log.system(`Running ${step} command: ${cmd}`);
      const r = await run({
        name: `stl-build-${dep.id}`, cmd, hostDir: src, workdir: cfg.rootDirectory || "", env: vars, nodeVersion: cfg.nodeVersion,
        onOut: (s, d) => log.chunk(s, d), shouldCancel: cancelled, deadline,
      });
      if (r.canceled) return finish(dep, log, "CANCELED", "Cancelled by user", started);
      if (r.code !== 0 || r.timedOut) throw new BuildError(diagnose(step, r));
    }

    const out = path.join(SITES_DIR(), dep.id);
    rmSync(out, { recursive: true, force: true });
    const server = SERVER_FRAMEWORKS.has(cfg.framework) && cfg.startCommand;
    if (server) {
      mkdirSync(out, { recursive: true });
      renameSync(src, path.join(out, "app"));
      const meta = { kind: "server", workdir: cfg.rootDirectory || "", startCommand: cfg.startCommand, nodeVersion: cfg.nodeVersion };
      writeFileSync(path.join(out, "meta.json"), JSON.stringify(meta));
      log.system(`Starting the app to check it responds: ${cfg.startCommand}`);
      const port = 19000 + Math.floor(Math.random() * 900);
      const app = serve({ name: `stl-check-${dep.id}`, cmd: cfg.startCommand, hostDir: path.join(out, "app"), workdir: meta.workdir, env: vars, nodeVersion: cfg.nodeVersion, port, onOut: (s, d) => log.chunk(s, d) });
      let alive = true;
      app.child.on("close", () => (alive = false));
      const ok = await waitForHttp(port, 90_000, () => alive);
      app.stop();
      if (!ok) throw new BuildError("The app did not respond to HTTP requests within 90 seconds. It must listen on the PORT environment variable.");
      log.system("Health check passed");
    } else {
      const outDir = path.join(appDir, cfg.outputDirectory || ".");
      if (!inside(src, outDir) || !existsSync(path.join(outDir, "index.html"))) {
        throw new BuildError(`No index.html found in the output directory "${cfg.outputDirectory || "."}". Check the Output Directory setting.`);
      }
      cpSync(outDir, out, { recursive: true, filter: (p) => !/[\\/](node_modules|\.git)([\\/]|$)/.test(p.slice(outDir.length)) });
      writeFileSync(path.join(out, "meta.json"), JSON.stringify({ kind: "static" }));
      const files = readdirSync(out).length;
      log.system(`Static output ready (${files} top-level entries)`);
    }
    if (await cancelled()) return finish(dep, log, "CANCELED", "Cancelled by user", started);
    return finish(dep, log, "READY", null, started);
  } catch (e) {
    const msg = e instanceof BuildError ? e.message : `Internal build error: ${e.message}`;
    log.line("stderr", msg);
    return finish(dep, log, "FAILED", msg, started);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function finish(dep, log, status, error, started) {
  if (status === "READY") log.system(`Deployment ready: ${urlFor(dep.alias)}`);
  if (status !== "READY") rmSync(path.join(SITES_DIR(), dep.id), { recursive: true, force: true });
  await log.close();
  const ms = Date.now() - started;
  await q(
    `UPDATE "Deployment" SET status = $2::"DeploymentStatus", "errorMessage" = $3, "finishedAt" = now(), "buildDurationMs" = $4,
       "readyAt" = CASE WHEN $2 = 'READY' THEN now() ELSE NULL END WHERE id = $1`,
    [dep.id, status, error, ms],
  );
  if (dep.target === "PRODUCTION") {
    if (status === "READY") {
      await q(`UPDATE "Project" SET "productionDeploymentId" = $2, status = 'READY', "updatedAt" = now() WHERE id = $1`, [dep.projectId, dep.id]);
    } else {
      await q(`UPDATE "Project" SET status = CASE WHEN "productionDeploymentId" IS NULL THEN 'ERROR'::"ProjectStatus" ELSE 'READY'::"ProjectStatus" END, "updatedAt" = now() WHERE id = $1`, [dep.projectId]);
    }
  }
  console.log(`[worker] ${dep.id} ${status} in ${(ms / 1000).toFixed(1)}s`);
}

async function loop(slot) {
  while (!stopping) {
    const dep = await claim().catch((e) => (console.error("[worker] claim failed", e.message), null));
    if (!dep) {
      await new Promise((r) => setTimeout(r, Number(process.env.WORKER_POLL_MS ?? 2000)));
      continue;
    }
    console.log(`[worker:${slot}] building ${dep.id}`);
    await build(dep);
  }
}

// Builds interrupted by a crash or restart of this machine are failed honestly, never left "building".
await q(
  `UPDATE "Deployment" SET status = 'FAILED', "errorMessage" = 'The build server restarted during this build. Please redeploy.', "finishedAt" = now()
   WHERE status = 'BUILDING' AND ("workerId" LIKE $1 OR "startedAt" < now() - make_interval(secs => $2))`,
  [`${hostname()}-%`, LIMITS.timeoutSec + 600],
);
mkdirSync(WORK_DIR, { recursive: true });
mkdirSync(SITES_DIR(), { recursive: true });
console.log(`[worker] ${WORKER_ID} ready · runner=${MODE} · concurrency=${CONCURRENCY}`);
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => ((stopping = true), setTimeout(() => pool.end().then(() => process.exit(0)), 500)));
await Promise.all(Array.from({ length: CONCURRENCY }, (_, i) => loop(i)));
