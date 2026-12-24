import { copyFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { build } from "vite";

const require = createRequire(import.meta.url);
const root = new URL("page", import.meta.url).pathname;
const distDir = new URL("../../dist", import.meta.url).pathname;

// spark.wasm may be absent from dist/ after a cached (output-restoring) build — restore it from
// @qntx/spark-wasm before serving, the same package copy-spark-wasm.ts reads.
export function ensureSparkWasm(): void {
  const out = join(distDir, "spark.wasm");
  if (!existsSync(out)) {
    const wasmPkg = join(require.resolve("@qntx/spark-wasm/package.json"), "..");
    copyFileSync(join(wasmPkg, "dist", "spark.wasm"), out);
  }
}

export async function buildPage(outDir: string): Promise<void> {
  await build({
    configFile: false,
    root,
    build: { outDir },
    // Same config consumers are told to use: "es" keeps the worker's dynamic imports as lazily
    // fetched chunks (the default "iife" inlines the spark backend into the initial worker).
    worker: { format: "es" },
    logLevel: "warn",
  });
}
