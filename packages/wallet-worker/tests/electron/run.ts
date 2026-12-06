/**
 * The `test:electron` driver: builds the package, bundles the harness renderer (browser target,
 * from dist/electron.mjs) and preload (CJS, electron external, from dist/electron/preload.mjs),
 * then runs plain Electron on the harness main and tees the JSON-lines log to stdout. Exit code is
 * the harness's own.
 *
 * Run from the package root: bun tests/electron/run.ts
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const packageDir = join(import.meta.dirname, "..", "..");
const harnessDir = join(packageDir, "tests", "electron");
const outDir = join(harnessDir, "dist");
mkdirSync(outDir, { recursive: true });

function run(command: string, args: string[], env?: Record<string, string>): number {
  const result = spawnSync(command, args, {
    cwd: packageDir,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  if (result.error !== undefined) {
    process.stderr.write(`${String(result.error)}\n`);
  }
  return result.status ?? 1;
}

// 1. The package itself — dist incl. kernel.electron.js.
if (run("bun", ["run", "build"]) !== 0) {
  process.exit(1);
}

// 2. The harness renderer and preload bundles.
if (
  run("bun", [
    "build",
    "--target",
    "browser",
    "--outdir",
    outDir,
    join(harnessDir, "renderer.ts"),
  ]) !== 0
) {
  process.exit(1);
}
if (
  run("bun", [
    "build",
    "--target",
    "node",
    "--format",
    "cjs",
    "--external",
    "electron",
    "--outfile",
    join(outDir, "preload.cjs"),
    join(harnessDir, "preload.ts"),
  ]) !== 0
) {
  process.exit(1);
}
// The harness main, bundled because Electron runs plain JS.
if (
  run("bun", [
    "build",
    "--target",
    "node",
    "--format",
    "esm",
    "--external",
    "electron",
    "--external",
    "@qntx/wallet-worker/electron/main",
    "--outfile",
    join(outDir, "main.mjs"),
    join(harnessDir, "main.ts"),
  ]) !== 0
) {
  process.exit(1);
}
// index.html is served from dist next to the bundles.
copyFileSync(join(harnessDir, "index.html"), join(outDir, "index.html"));

// 3. The harness itself. ELECTRON_RUN_AS_NODE must be unset — with it the binary is plain Node.
const env = { ...process.env };
delete env["ELECTRON_RUN_AS_NODE"];
const electronPath: unknown = createRequire(import.meta.url)("electron");
if (typeof electronPath !== "string") {
  throw new TypeError("electron did not resolve to a binary path");
}
const electron = spawnSync(electronPath, [join(outDir, "main.mjs")], {
  cwd: packageDir,
  stdio: "inherit",
  env,
});
if (electron.error !== undefined) {
  process.stderr.write(`${String(electron.error)}\n`);
}
process.exit(electron.status ?? 1);
