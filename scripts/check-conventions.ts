/// <reference types="node" />
/**
 * Repository conventions that used to be prose — offline, runs in `lint`:
 *
 * - No decorative separator comments: a comment line carrying a run of box-drawing characters or of
 *   eight or more `-`, `=`, `~`, `*`, `_` or `#` is a finding in every tracked source file.
 * - Package scripts stay build-free: a package's own `lint`, `typecheck` or `test` script never
 *   builds a workspace package (`vp run …#build`, `bun run build`); the root scripts build the
 *   consumed packages first.
 * - The Nitro registry is an allow-list: `packages/wallet-native/nitro.json` registers exactly the
 *   hybrid objects below. A capability that holds, produces or unwraps secrets (keystore, passkey,
 *   store, the card reader, reading the secure input) is a kernel-only JSI host object and never
 *   appears here; registering a new object means adding it to `NITRO_OBJECTS` with the reason it
 *   holds no secret.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");

const SOURCE =
  /\.(?:[cm]?[jt]sx?|sh|ya?ml|toml|kt|kts|swift|java|c|cc|cpp|h|hpp|mm?|gradle|rb|py)$|(?:^|\/)Dockerfile[^/]*$/;

/** Generated, vendored or byte-frozen trees: not written here, so not judged here. */
const SEPARATOR_EXEMPT: ReadonlyArray<RegExp> = [
  /^vectors\//,
  /\/generated\//,
  /\/vendor\//,
  /\/nitrogen\//,
  /^apps\/gateway\/worker-configuration\.d\.ts$/,
  /^packages\/wallet-engine\/src\/connect\/inject\.generated\.ts$/,
  /^packages\/wallet-engine\/tests\/fixtures\//,
  /^apps\/harness\/patches\//,
];

const COMMENT = /^\s*(?:\/\/|\/\*+|\*+\/?|#|--|<!--)/;
/** A Markdown table rule inside a doc comment (`* | --- | --- |`) is structure, not decoration. */
const TABLE_ROW = /^\s*(?:\/\/|\*|#)?\s*\|.*\|\s*$/;
const RULE = /[\u2500-\u257F]{3,}|-{8,}|={8,}|~{8,}|\*{8,}|_{8,}|#{8,}/;

/** The 1-based lines of `text` that are decorative separator comments. */
export const separatorLines = (text: string): number[] =>
  text
    .split("\n")
    .flatMap((line, index) =>
      COMMENT.test(line) && RULE.test(line) && !TABLE_ROW.test(line) ? [index + 1] : [],
    );

const GATED_SCRIPT = /^(?:lint|typecheck|test)$/;
const BUILDS = /#build\b|\b(?:bun|npm|pnpm|yarn)\s+run\s+build\b|\bvp\s+(?:build|pack)\b/;

/** The gated scripts of one package manifest that build a workspace package. */
export const buildingScripts = (manifest: unknown): string[] => {
  const scripts =
    typeof manifest === "object" && manifest !== null && "scripts" in manifest
      ? (manifest as { scripts?: unknown }).scripts
      : undefined;
  if (typeof scripts !== "object" || scripts === null) {
    return [];
  }
  return Object.entries(scripts).flatMap(([name, command]) =>
    GATED_SCRIPT.test(name) && typeof command === "string" && BUILDS.test(command) ? [name] : [],
  );
};

/** Every hybrid object Nitro may register, with the reason it holds no secret. */
export const NITRO_OBJECTS: Readonly<Record<string, string>> = {
  KernelHost: "the transport to the kernel runtime: carries protocol frames, never key material",
  SecureInputView: "exposes only idle | empty | filled | submitted; the kernel reads the content",
  CloudKitStore: "moves backup ciphertext only",
  GoogleDriveAuth: "yields a drive.appdata access token that cannot move value",
};

/** Registered hybrid objects outside the allow-list, and allow-list entries no longer registered. */
export const nitroFindings = (nitro: unknown): string[] => {
  const autolinking =
    typeof nitro === "object" && nitro !== null && "autolinking" in nitro
      ? (nitro as { autolinking?: unknown }).autolinking
      : undefined;
  const registered =
    typeof autolinking === "object" && autolinking !== null ? Object.keys(autolinking) : [];
  return [
    ...registered
      .filter((name) => !(name in NITRO_OBJECTS))
      .map((name) => `nitro.json registers ${name}, which is not in NITRO_OBJECTS`),
    ...Object.keys(NITRO_OBJECTS)
      .filter((name) => !registered.includes(name))
      .map((name) => `NITRO_OBJECTS lists ${name}, which nitro.json no longer registers`),
  ];
};

export const checkRepository = (root: string): string[] => {
  const findings: string[] = [];
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter((path) => path !== "" && SOURCE.test(path))
    .filter((path) => !SEPARATOR_EXEMPT.some((exempt) => exempt.test(path)));
  for (const path of tracked) {
    if (!existsSync(join(root, path))) {
      continue;
    }
    for (const line of separatorLines(readFileSync(join(root, path), "utf8"))) {
      findings.push(`${path}:${String(line)}: decorative separator comment`);
    }
  }
  for (const group of ["packages", "apps"]) {
    for (const entry of readdirSync(join(root, group), { withFileTypes: true })) {
      const manifestPath = join(root, group, entry.name, "package.json");
      if (!entry.isDirectory() || !existsSync(manifestPath)) {
        continue;
      }
      const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
      for (const name of buildingScripts(manifest)) {
        findings.push(
          `${group}/${entry.name}/package.json: script "${name}" builds a workspace package; package scripts stay build-free (the root scripts build first)`,
        );
      }
    }
  }
  const nitro: unknown = JSON.parse(
    readFileSync(join(root, "packages/wallet-native/nitro.json"), "utf8"),
  );
  findings.push(...nitroFindings(nitro));
  return findings;
};

if (import.meta.main) {
  const findings = checkRepository(ROOT);
  for (const finding of findings) {
    console.error(finding);
  }
  if (findings.length > 0) {
    process.exitCode = 1;
  } else {
    console.log("conventions: ok");
  }
}
