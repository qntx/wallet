/// <reference types="node" />
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vite-plus/test";

import { bundledPackages, isRecord, readPackageVersion } from "./kernel-manifest.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const markerIds = (bundle: string): string[] => {
  const ids: string[] = [];
  for (const match of bundle.matchAll(/^\t\/\/ (node_modules\/\S+)$/gm)) {
    const [, marker] = match;
    if (marker === undefined) {
      throw new Error("kernel bundle marker without a path");
    }
    ids.push(resolve(ROOT, marker));
  }
  return ids;
};

const bundledField = (manifest: unknown): unknown => {
  if (!isRecord(manifest)) {
    throw new TypeError("kernel manifest is not an object");
  }
  return manifest["bundled"];
};

const versionLookup =
  (versions: ReadonlyMap<string, string>) =>
  (dir: string): string => {
    const version = versions.get(dir);
    if (version === undefined) {
      throw new Error(`unexpected package dir ${dir}`);
    }
    return version;
  };

describe("bundledPackages", () => {
  it("records every package the committed kernel bundle inlines", () => {
    const bundle = readFileSync(
      resolve(ROOT, "packages/wallet-native/kernel/generated/kernel-entry.js"),
      "utf8",
    );
    const ids = markerIds(bundle);
    const manifest: unknown = JSON.parse(
      readFileSync(
        resolve(ROOT, "packages/wallet-native/kernel/generated/kernel.manifest.json"),
        "utf8",
      ),
    );
    const expected = bundledField(manifest);
    const bundled = bundledPackages(ids, readPackageVersion);
    expect(bundled).toStrictEqual(expected);
    expect(bundled).toHaveProperty("ox");
    expect(bundled).toHaveProperty("cborg");
  });

  it("extracts scoped and unscoped packages and skips non-registry modules", () => {
    const alphaDir = "/r/node_modules/.bun/alpha@1.0.0/node_modules/alpha";
    const betaDir = "/r/node_modules/.bun/@scope+beta@2.0.0/node_modules/@scope/beta";
    const versions = new Map([
      [alphaDir, "1.0.0"],
      [betaDir, "2.0.0"],
    ]);
    const versionOf = versionLookup(versions);
    const bundled = bundledPackages(
      [
        "\0rolldown/runtime.js",
        "/r/packages/wallet-kernel/src/kernel.ts",
        `${alphaDir}/index.js`,
        `${alphaDir}/submodule.js`,
        `${betaDir}/index.js`,
      ],
      versionOf,
    );
    expect(bundled).toStrictEqual({ "@scope/beta": "2.0.0", alpha: "1.0.0" });
  });

  it("throws when one package is bundled in two versions", () => {
    const dir1 = "/r/node_modules/.bun/one@1.0.0/node_modules/alpha";
    const dir2 = "/r/node_modules/.bun/two@1.0.0/node_modules/alpha";
    const versions = new Map([
      [dir1, "1.0.0"],
      [dir2, "2.0.0"],
    ]);
    const versionOf = versionLookup(versions);
    expect(() => bundledPackages([`${dir1}/index.js`, `${dir2}/index.js`], versionOf)).toThrow(
      `alpha is bundled in two versions: 1.0.0 (${dir1}) and 2.0.0 (${dir2})`,
    );
  });
});
