/// <reference types="node" />
/**
 * Shared kernel-manifest pieces: bun.lock parsing and the exact-pin library/bundle resolution used
 * by both the wallet-worker manifest script and `scripts/build-kernel.ts`. Callers assemble their
 * own manifest shape on top.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type ManifestLibrary = {
  readonly name: string;
  readonly version: string;
  readonly integrity: string;
};
export type ManifestBundle = { readonly file: string; readonly sha256: string };

/**
 * Bun.lock is JSONC: generated entries carry trailing commas but no comments. Stripping commas
 * ahead of `}`/`]` makes it strict JSON; entry values are single-line, so the pattern cannot match
 * inside a string.
 */
export function parseLockfile(text: string): unknown {
  return JSON.parse(text.replaceAll(/,(\s*[}\]])/g, "$1")) as unknown;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function lockPackages(bunLock: unknown): Record<string, unknown> {
  const packages = isRecord(bunLock) ? bunLock["packages"] : undefined;
  return isRecord(packages) ? packages : {};
}

export function stringMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (typeof entry === "string") {
        out[key] = entry;
      }
    }
  }
  return out;
}

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** Reads `<packageDir>/package.json`; throws TypeError when its version is not a string. */
export function readPackageVersion(packageDir: string): string {
  const pkg: unknown = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  const version = isRecord(pkg) ? pkg["version"] : undefined;
  if (typeof version !== "string") {
    throw new TypeError(`${packageDir}/package.json: version is not a string`);
  }
  return version;
}

/**
 * Name -> version of every registry package with code in a bundle, from the bundler's module ids.
 * Ids outside node_modules (workspace source) and bundler virtual modules (`\0`) are skipped; the
 * version is the package root's package.json. Throws when one package is bundled in two versions,
 * naming both package dirs.
 */
export function bundledPackages(
  moduleIds: Iterable<string>,
  versionOf: (packageDir: string) => string,
): Record<string, string> {
  const marker = "/node_modules/";
  const seen = new Map<string, { readonly dir: string; readonly version: string }>();
  for (const id of moduleIds) {
    const markerAt = id.lastIndexOf(marker);
    if (id.startsWith("\0") || markerAt === -1) {
      continue;
    }
    const start = markerAt + marker.length;
    const segments = id.slice(start).split("/");
    const name = segments.slice(0, segments[0]?.startsWith("@") === true ? 2 : 1).join("/");
    const dir = id.slice(0, start + name.length);
    const first = seen.get(name);
    if (first?.dir === dir) {
      continue;
    }
    const version = versionOf(dir);
    if (first !== undefined && first.version !== version) {
      throw new Error(
        `${name} is bundled in two versions: ${first.version} (${first.dir}) and ${version} (${dir})`,
      );
    }
    seen.set(name, first ?? { dir, version });
  }
  return Object.fromEntries(
    [...seen]
      .map(([name, { version }]) => [name, version] as const)
      .toSorted(([a], [b]) => a.localeCompare(b)),
  );
}

/**
 * `dependencies` is the kernel package's dependency table, `backendDependencies` any host-side
 * backend packages, `lockPackages` the `packages` section of a parsed bun.lock. A dependency
 * resolving to a `workspace:` path is bundled source, not a registry library — it is not listed
 * (its contract is pinned by `protocol`/`vaultFormat`). Everything else must be an exact pin that
 * resolves to itself with a recorded integrity.
 */
export function manifestLibraries(input: {
  readonly dependencies: Readonly<Record<string, string>>;
  readonly backendDependencies?: Readonly<Record<string, string>>;
  readonly lockPackages: Readonly<Record<string, unknown>>;
}): ManifestLibrary[] {
  const libraries: ManifestLibrary[] = [];
  const entries = [
    ...Object.entries(input.dependencies),
    ...Object.entries(input.backendDependencies ?? {}),
  ].toSorted(([a], [b]) => a.localeCompare(b));
  for (const [name, spec] of entries) {
    if (!EXACT_VERSION.test(spec)) {
      throw new Error(`${name}: kernel dependencies must be exact versions, got "${spec}"`);
    }
    const entry = input.lockPackages[name];
    const resolvedField: unknown = Array.isArray(entry) ? entry[0] : undefined;
    const integrity: unknown = Array.isArray(entry) ? entry[3] : undefined;
    if (typeof resolvedField !== "string") {
      throw new TypeError(`${name}: not resolved in bun.lock`);
    }
    const resolved = resolvedField.slice(name.length + 1);
    if (resolved.startsWith("workspace:")) {
      continue;
    }
    if (resolved !== spec) {
      throw new Error(`${name}: pinned ${spec} but bun.lock resolves ${resolved}`);
    }
    if (typeof integrity !== "string" || integrity.length === 0) {
      throw new Error(`${name}: bun.lock records no integrity`);
    }
    libraries.push({ name, version: spec, integrity });
  }
  return libraries;
}

/** SHA-256 of each emitted bundle file. */
export function manifestBundles(
  bundles: ReadonlyArray<{ readonly file: string; readonly bytes: Uint8Array }>,
): ManifestBundle[] {
  return bundles.map(({ file, bytes }) => ({
    file,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  }));
}
