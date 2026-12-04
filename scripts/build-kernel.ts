/**
 * Build the kernel runtime payload for `@qntx/wallet-native`: bundle `kernel/kernel-entry.ts` into
 * one classic script with the repo's pinned bundler (rolldown via vite-plus — deterministic across
 * machines, unlike `bun build` whose output varies by bun version) and emit
 * `kernel/generated/kernel-entry.js` plus `kernel/generated/kernel.manifest.json`.
 *
 * Bytecode is deliberately NOT compiled here: hermesc output is not reproducible across machines
 * and Hermes only loads its own bytecode version, so the consuming app compiles the committed JS
 * with its own hermesc at build time (`packages/wallet-native/scripts/compile-kernel.mjs`). The
 * runtime SHA-256 check was removed with the runtime integrity story — the manifest SHA pins the
 * bundle, and `KernelRuntime` still verifies the bytecode magic/version.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "vite";
import type { OutputChunk, RolldownOutput } from "vite/rolldown";

import { VAULT_FORMAT } from "../packages/wallet-kernel/src/vault/store.ts";
import { PROTOCOL_VERSION } from "../packages/wallet/src/protocol/index.ts";
import { kernelBuildConfig } from "./kernel-build-config.ts";
import {
  bundledPackages,
  isRecord,
  lockPackages,
  manifestBundles,
  manifestLibraries,
  parseLockfile,
  readPackageVersion,
  stringMap,
} from "./kernel-manifest.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const entry = resolve(root, "packages/wallet-native/kernel/kernel-entry.ts");
const outDir = resolve(root, "packages/wallet-native/kernel/generated");

mkdirSync(outDir, { recursive: true });

// One iife classic-script bundle — the shared config pins the resolve conditions and keeps
// nothing external: Hermes has no module loader, so deps+peers are inlined, not left as IIFE
// parameters.
const built = await build(kernelBuildConfig(entry, outDir));
const isRolldownOutput = (value: unknown): value is RolldownOutput =>
  isRecord(value) && Array.isArray(value["output"]);
const builtOutputs: ReadonlyArray<unknown> = Array.isArray(built) ? built : [built];
const outputs = builtOutputs.flatMap((output) => {
  if (!isRolldownOutput(output)) {
    throw new Error("kernel build returned a watcher, not bundle output");
  }
  return output.output;
});
const chunks = outputs.filter((output): output is OutputChunk => output.type === "chunk");
const entryChunk = chunks.find((output) => output.fileName === "kernel-entry.js");
if (entryChunk === undefined) {
  throw new Error("kernel build produced no kernel-entry.js chunk");
}
const moduleIds = Object.entries(entryChunk.modules)
  .filter(([, module]) => module.renderedLength > 0)
  .map(([id]) => id);
const generated = resolve(outDir, "kernel-entry.js");
const bytes = readFileSync(generated);
const head = bytes.toString("utf8").slice(0, 2000);
if (/\(function\s*\([^)]+/.test(head) || head.includes("import ") || head.includes("require(")) {
  throw new Error(
    "kernel-entry.js is not self-contained: an externalized dependency leaked an IIFE parameter or import — check rolldownOptions.external",
  );
}
console.log(
  `kernel-entry.js: ${bytes.length} bytes, sha256 ${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}…`,
);

// Manifest: the exact-pinned registry libraries the kernel package inlines
// (workspace sources are bundled source, not libraries — same rule as the
// wallet-worker manifest), every registry package with rendered code in the
// bundle derived from rolldown's module graph, the injected backends' ABI pins,
// plus the bundle's SHA-256. `@qntx/spark` resolves through the kernel package
// — the ABI version recorded is the one the bundle was built against.
const kernelPkg: unknown = JSON.parse(
  readFileSync(resolve(root, "packages/wallet-kernel/package.json"), "utf8"),
);
const nativePkg: unknown = JSON.parse(
  readFileSync(resolve(root, "packages/wallet-native/package.json"), "utf8"),
);
const nativeDevDeps = stringMap(isRecord(nativePkg) ? nativePkg["devDependencies"] : undefined);
const sparkRequire = createRequire(resolve(root, "packages/wallet-kernel/package.json"));
const sparkCrypto: unknown = await import(
  pathToFileURL(sparkRequire.resolve("@qntx/spark/crypto")).href
);
const isSparkCrypto = (value: unknown): value is { SPARK_ABI_VERSION: number } =>
  isRecord(value) && typeof value["SPARK_ABI_VERSION"] === "number";
if (!isSparkCrypto(sparkCrypto)) {
  throw new TypeError("@qntx/spark/crypto: SPARK_ABI_VERSION missing");
}
const { SPARK_ABI_VERSION } = sparkCrypto;
const nostrKernel: unknown = await import(
  pathToFileURL(resolve(root, "packages/wallet-native/kernel/nostr.ts")).href
);
const isNostrKernel = (value: unknown): value is { NOSTR_NATIVE_ABI_VERSION: number } =>
  isRecord(value) && typeof value["NOSTR_NATIVE_ABI_VERSION"] === "number";
if (!isNostrKernel(nostrKernel)) {
  throw new TypeError("kernel/nostr: NOSTR_NATIVE_ABI_VERSION missing");
}
const { NOSTR_NATIVE_ABI_VERSION } = nostrKernel;
const manifest = {
  protocol: PROTOCOL_VERSION,
  vaultFormat: VAULT_FORMAT,
  backends: {
    spark: { abiVersion: SPARK_ABI_VERSION },
    nostr: { abiVersion: NOSTR_NATIVE_ABI_VERSION },
  },
  libraries: manifestLibraries({
    dependencies: stringMap(isRecord(kernelPkg) ? kernelPkg["dependencies"] : undefined),
    backendDependencies: {
      "@qntx/spark-native": nativeDevDeps["@qntx/spark-native"] ?? "",
      "@qntx/nostr-native": nativeDevDeps["@qntx/nostr-native"] ?? "",
    },
    lockPackages: lockPackages(parseLockfile(readFileSync(resolve(root, "bun.lock"), "utf8"))),
  }),
  bundled: bundledPackages(moduleIds, readPackageVersion),
  bundles: manifestBundles([{ file: "kernel-entry.js", bytes }]),
};
const manifestPath = resolve(outDir, "kernel.manifest.json");
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(
  `kernel.manifest.json: ${manifest.libraries.length} libraries, ${Object.keys(manifest.bundled).length} bundled packages, 1 bundle`,
);
