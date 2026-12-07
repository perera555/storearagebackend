// Executes customer commands. Production: one Docker container per step, with CPU / memory / process limits,
// no Linux capabilities, a non-root user and no access to the worker's own secrets.
// Development only: WORKER_RUNNER=process runs commands directly. It is NOT isolated and refuses to start in production.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const MODE = process.env.WORKER_RUNNER ?? "docker";
if (MODE === "process" && (process.env.NODE_ENV === "production" || process.env.WORKER_UNSAFE_LOCAL !== "1")) {
  throw new Error("WORKER_RUNNER=process is for local development only (set WORKER_UNSAFE_LOCAL=1, never in production)");
}
if (!["docker", "process"].includes(MODE)) throw new Error(`Unknown WORKER_RUNNER ${MODE}`);

export const LIMITS = {
  cpus: process.env.BUILD_CPUS ?? "1",
  memory: process.env.BUILD_MEMORY ?? "2g",
  pids: process.env.BUILD_PIDS ?? "512",
  timeoutSec: Number(process.env.BUILD_TIMEOUT_SEC ?? 900),
  runtimeMemory: process.env.RUNTIME_MEMORY ?? "512m",
  runtimeCpus: process.env.RUNTIME_CPUS ?? "0.5",
};
const isWin = process.platform === "win32";
const image = (node) => `node:${node}-bookworm-slim`;

function dockerArgs({ name, hostDir, workdir, envFile, cpus, memory, network, publish }) {
  return [
    "run", "--rm", "--name", name,
    "--cpus", cpus, "--memory", memory, "--memory-swap", memory, "--pids-limit", LIMITS.pids,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "1000:1000",
    "--network", network,
    "--tmpfs", "/tmp:rw,size=1g", "-e", "HOME=/tmp",
    "-v", `${hostDir}:/workspace`, "-w", path.posix.join("/workspace", workdir),
    "--env-file", envFile,
    ...(process.env.DOCKER_RUNTIME ? ["--runtime", process.env.DOCKER_RUNTIME] : []), // e.g. runsc (gVisor)
    ...(publish ? ["-p", publish] : []),
  ];
}

function withEnvFile(vars, fn) {
  // Secrets go through a 0600 file, not the command line (which other users could read in `ps`).
  const dir = mkdtempSync(path.join(tmpdir(), "stl-env-"));
  const file = path.join(dir, "env");
  writeFileSync(file, Object.entries(vars).map(([k, v]) => `${k}=${String(v).replace(/\n/g, "\\n")}`).join("\n"), { mode: 0o600 });
  return fn(file, () => rmSync(dir, { recursive: true, force: true }));
}

function killTree(child, name) {
  if (MODE === "docker") spawnSync("docker", ["kill", name], { stdio: "ignore" });
  else if (isWin) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
}

function launch({ name, cmd, hostDir, workdir, env, nodeVersion, runtime, port }) {
  if (MODE === "docker") {
    return withEnvFile(env, (envFile, cleanup) => {
      const args = dockerArgs({
        name, hostDir, workdir, envFile,
        cpus: runtime ? LIMITS.runtimeCpus : LIMITS.cpus,
        memory: runtime ? LIMITS.runtimeMemory : LIMITS.memory,
        network: runtime ? (process.env.RUNTIME_NETWORK ?? "bridge") : (process.env.BUILD_NETWORK ?? "bridge"),
        publish: runtime ? `127.0.0.1:${port}:3000` : null,
      });
      const child = spawn("docker", [...args, image(nodeVersion), "sh", "-c", cmd], { stdio: ["ignore", "pipe", "pipe"] });
      child.on("exit", cleanup);
      return child;
    });
  }
  const base = Object.fromEntries(["PATH", "Path", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ComSpec"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  return spawn(cmd, { shell: true, cwd: path.join(hostDir, workdir), env: { ...base, ...env }, detached: !isWin, stdio: ["ignore", "pipe", "pipe"] });
}

/** Runs one build step. Resolves with { code, timedOut, canceled }. */
export function run({ name, cmd, hostDir, workdir, env, nodeVersion, onOut, shouldCancel, deadline }) {
  return new Promise((resolve) => {
    const child = launch({ name, cmd, hostDir, workdir, env, nodeVersion });
    let timedOut = false, canceled = false;
    child.stdout.on("data", (d) => onOut("stdout", d));
    child.stderr.on("data", (d) => onOut("stderr", d));
    const tick = setInterval(async () => {
      if (Date.now() > deadline) (timedOut = true), killTree(child, name);
      else if (await shouldCancel()) (canceled = true), killTree(child, name);
    }, 2000);
    child.on("error", (e) => onOut("stderr", Buffer.from(`Could not start the build: ${e.message}\n`)));
    child.on("close", (code) => {
      clearInterval(tick);
      resolve({ code: code ?? 1, timedOut, canceled });
    });
  });
}

/** Starts a long-running app (runtime). In Docker it listens on 3000 inside, published to 127.0.0.1:<port>. */
export function serve({ name, cmd, hostDir, workdir, env, nodeVersion, port, onOut }) {
  const vars = { ...env, PORT: MODE === "docker" ? "3000" : String(port), HOSTNAME: MODE === "docker" ? "0.0.0.0" : "127.0.0.1", NODE_ENV: "production" };
  const child = launch({ name, cmd, hostDir, workdir, env: vars, nodeVersion, runtime: true, port });
  child.stdout.on("data", (d) => onOut("stdout", d));
  child.stderr.on("data", (d) => onOut("stderr", d));
  return { child, stop: () => killTree(child, name) };
}

/** Waits until http://127.0.0.1:<port>/ answers with a non-5xx status. */
export async function waitForHttp(port, timeoutMs, isAlive) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!isAlive()) return false;
    const r = await fetch(`http://127.0.0.1:${port}/`, { redirect: "manual", signal: AbortSignal.timeout(3000) }).catch(() => null);
    if (r && r.status < 500) return true;
    await new Promise((s) => setTimeout(s, 500));
  }
  return false;
}
