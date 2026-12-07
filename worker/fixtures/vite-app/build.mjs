// Stands in for `vite build` (no network needed): writes dist/ with an env-dependent page.
import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("dist/assets", { recursive: true });
console.log("building for", process.env.STORLYTIC_ENV);
writeFileSync("dist/index.html", `<!doctype html><div id="app">Vite fixture · GREETING=${process.env.GREETING ?? "unset"}</div><script src="/assets/app-1a2b3c4d5e.js"></script>`);
writeFileSync("dist/assets/app-1a2b3c4d5e.js", "console.log('ok')");
console.log("dist ready");
