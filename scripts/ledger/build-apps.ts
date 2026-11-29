/**
 * Build the pinned Ledger apps (scripts/ledger/apps.json) into speculos-loadable ELFs under
 * .cache/ledger/elf/<app>.elf.
 *
 * Each app is shallow-cloned at its pinned commit and built inside the pinned
 * ledger-app-builder-lite image against a ledger-secure-sdk clone at the pinned tag
 * (BOLOS_SDK=<clone>, TARGET=nanos2 — Nano S+). The build is idempotent: an app is skipped when its
 * ELF exists and .cache/ledger/build.json records the same commit+sdk+image.
 *
 * The builder image is multi-arch: it runs natively on both arm64 (local) and amd64 (CI).
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import pins from "./apps.json" with { type: "json" };

import { capture, ensureClone, run } from "./clone.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const cache = resolve(root, ".cache/ledger");
const srcDir = resolve(cache, "src");
const sdkDir = resolve(cache, "sdk");
const elfDir = resolve(cache, "elf");
const buildJsonPath = resolve(cache, "build.json");

const builderImage = pins.images.builder;

type BuildRecord = {
  commit: string;
  sdk: string;
  sdkCommit: string;
  image: string;
  seconds: number;
  builtAt: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBuildRecord(value: unknown): value is BuildRecord {
  return (
    isRecord(value) &&
    typeof value["commit"] === "string" &&
    typeof value["sdk"] === "string" &&
    typeof value["sdkCommit"] === "string" &&
    typeof value["image"] === "string" &&
    typeof value["seconds"] === "number" &&
    typeof value["builtAt"] === "string"
  );
}

function loadBuildJson(): Record<string, BuildRecord> {
  if (!existsSync(buildJsonPath)) {
    return {};
  }
  const raw: unknown = JSON.parse(readFileSync(buildJsonPath, "utf8"));
  if (!isRecord(raw)) {
    return {};
  }
  const records: Record<string, BuildRecord> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (isBuildRecord(value)) {
      records[key] = value;
    }
  }
  return records;
}

mkdirSync(srcDir, { recursive: true });
mkdirSync(sdkDir, { recursive: true });
mkdirSync(elfDir, { recursive: true });

const records = loadBuildJson();
for (const [key, app] of Object.entries(pins.apps)) {
  const elf = resolve(elfDir, `${key}.elf`);
  const prev = records[key];
  if (
    existsSync(elf) &&
    prev?.commit === app.commit &&
    prev.sdk === app.sdk &&
    prev.sdkCommit === app.sdkCommit &&
    prev.image === builderImage
  ) {
    console.log(`${key}: up to date, skipping`);
    continue;
  }

  ensureClone(resolve(srcDir, key), app.repo, app.tag, app.commit, app.submodules);
  // SDK is pinned by commit (sdkCommit) like the apps; cloned lazily so a cache hit on the
  // ELFs does no network work at all.
  ensureClone(resolve(sdkDir, app.sdk), "LedgerHQ/ledger-secure-sdk", app.sdk, app.sdkCommit);

  const started = Date.now();
  run("docker", [
    "run",
    "--rm",
    "-v",
    `${cache}:/work`,
    "-w",
    `/work/src/${key}`,
    "-e",
    `BOLOS_SDK=/work/sdk/${app.sdk}`,
    builderImage,
    "make",
    "-j",
    `TARGET=${pins.target}`,
    ...app.make,
  ]);
  const seconds = Math.round((Date.now() - started) / 1000);

  const built = resolve(srcDir, key, "build", pins.target, "bin", "app.elf");
  if (!existsSync(built)) {
    throw new Error(`${key}: expected ELF missing at ${built}`);
  }
  copyFileSync(built, elf);

  records[key] = {
    commit: app.commit,
    sdk: app.sdk,
    sdkCommit: app.sdkCommit,
    image: builderImage,
    seconds,
    builtAt: new Date().toISOString(),
  };
  writeFileSync(buildJsonPath, `${JSON.stringify(records, null, 2)}\n`);
  console.log(`${key}: built in ${String(seconds)}s -> ${elf}`);
}
