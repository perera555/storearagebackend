/**
 * Framework detection from a project's root directory listing and package.json.
 * `kind` decides how a deployment is served: "static" files from the output directory, or a "server" process.
 */
export const FRAMEWORKS = {
  nextjs: { label: "Next.js", kind: "server" },
  vite: { label: "Vite", kind: "static" },
  react: { label: "React (Create React App)", kind: "static" },
  node: { label: "Node.js", kind: "server" },
  static: { label: "Static website", kind: "static" },
} as const;
export type Framework = keyof typeof FRAMEWORKS;
export const FRAMEWORK_IDS = Object.keys(FRAMEWORKS) as [Framework, ...Framework[]];
export const NODE_VERSIONS = ["18", "20", "22", "24"] as const;

export type BuildSettings = {
  framework: Framework;
  packageManager: "npm" | "pnpm" | "yarn" | "bun";
  installCommand: string | null;
  buildCommand: string | null;
  outputDirectory: string | null;
  startCommand: string | null;
  nodeVersion: string;
};

type Pkg = { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string>; engines?: { node?: string } };

function nodeVersion(pkg: Pkg | null, nvmrc: string | null) {
  const wanted = (nvmrc ?? pkg?.engines?.node ?? "").match(/(\d{2})/)?.[1];
  return wanted && (NODE_VERSIONS as readonly string[]).includes(wanted) ? wanted : "22";
}

export function detectFramework(files: string[], packageJson: string | null, nvmrc: string | null = null): BuildSettings & { detected: boolean } {
  let pkg: Pkg | null = null;
  try {
    pkg = packageJson ? (JSON.parse(packageJson) as Pkg) : null;
  } catch {
    pkg = null;
  }
  const has = (f: string) => files.includes(f);
  const packageManager = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lockb") || has("bun.lock") ? "bun" : "npm";
  const run = (script: string) => (packageManager === "npm" ? `npm run ${script}` : `${packageManager} run ${script}`);
  const install = {
    npm: has("package-lock.json") ? "npm ci" : "npm install",
    pnpm: "pnpm install --frozen-lockfile",
    yarn: "yarn install --frozen-lockfile",
    bun: "bun install",
  }[packageManager];
  const base = { packageManager, nodeVersion: nodeVersion(pkg, nvmrc) } as const;

  if (!pkg) {
    return { ...base, framework: "static", detected: has("index.html"), installCommand: null, buildCommand: null, outputDirectory: ".", startCommand: null };
  }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const scripts = pkg.scripts ?? {};
  const build = scripts.build ? run("build") : null;
  if (deps.next) return { ...base, framework: "nextjs", detected: true, installCommand: install, buildCommand: build ?? "npx next build", outputDirectory: ".next", startCommand: scripts.start ? run("start") : "npx next start" };
  if (deps.vite) return { ...base, framework: "vite", detected: true, installCommand: install, buildCommand: build ?? "npx vite build", outputDirectory: "dist", startCommand: null };
  if (deps["react-scripts"]) return { ...base, framework: "react", detected: true, installCommand: install, buildCommand: build ?? "npx react-scripts build", outputDirectory: "build", startCommand: null };
  if (scripts.start) return { ...base, framework: "node", detected: true, installCommand: install, buildCommand: build, outputDirectory: null, startCommand: run("start") };
  return { ...base, framework: "static", detected: false, installCommand: install, buildCommand: build, outputDirectory: build ? "dist" : ".", startCommand: null };
}
