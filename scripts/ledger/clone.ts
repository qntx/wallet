/** Shallow-clone helper shared by the app build and the bundle generator. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

export function run(cmd: string, args: string[], opts: { cwd?: string } = {}): void {
  const result = spawnSync(cmd, args, { stdio: "inherit", cwd: opts.cwd });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} exited with ${String(result.status)}`);
  }
}

export function capture(cmd: string, args: string[]): string {
  const result = spawnSync(cmd, args, { stdio: ["ignore", "pipe", "inherit"] });
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} exited with ${String(result.status)}`);
  }
  return result.stdout.toString().trim();
}

/**
 * Shallow-clone `tag` of `repo` into `dir` and verify HEAD is `commit`. Existing checkouts are
 * reused only when HEAD already matches; anything else is replaced so a stale or moved tag can
 * never slip in silently.
 */
export function ensureClone(
  dir: string,
  repo: string,
  tag: string,
  commit: string,
  submodules: string[] = [],
): void {
  const fetchSubmodules = (): void => {
    // Submodule commits are pinned by the parent tree; only the paths the build needs are
    // fetched (some repos list docs-only submodules on SSH URLs that are not routable).
    if (submodules.length === 0) {
      return;
    }
    run("git", [
      "-c",
      "http.version=HTTP/1.1",
      "-c",
      "url.https://github.com/.insteadOf=git@github.com:",
      "-C",
      dir,
      "submodule",
      "update",
      "--init",
      "--depth",
      "1",
      "--",
      ...submodules,
    ]);
  };
  if (existsSync(resolve(dir, ".git"))) {
    const head = capture("git", ["-C", dir, "rev-parse", "HEAD"]);
    if (head === commit) {
      fetchSubmodules();
      return;
    }
    console.log(`${dir}: HEAD ${head} != pinned ${commit}, re-cloning`);
    rmSync(dir, { recursive: true, force: true });
  }
  mkdirSync(dir, { recursive: true });
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      // HTTP/1.1: the smart-HTTP transfer truncates under HTTP/2 through some proxies.
      run("git", [
        "-c",
        "http.version=HTTP/1.1",
        "clone",
        "--depth",
        "1",
        "--branch",
        tag,
        `https://github.com/${repo}.git`,
        dir,
      ]);
      const head = capture("git", ["-C", dir, "rev-parse", "HEAD"]);
      if (head !== commit) {
        throw new Error(`${repo}@${tag}: cloned HEAD ${head} != pinned commit ${commit}`);
      }
      fetchSubmodules();
      return;
    } catch (error) {
      lastError = error;
      rmSync(dir, { recursive: true, force: true });
    }
  }
  throw lastError;
}
