/// <reference types="node" />
/**
 * `bun audit` against bun.lock and apps/harness/bun.lock, minus the accepted advisories below — the
 * one command the `audit` job in `ci.yml`, the daily `audit.yml` and the publish workflow's
 * `verify` job run. apps/harness is outside the root workspace and Dependabot's bun updater cannot
 * install it (its `link:` dependencies need bun >= 1.4.4, the updater ships 1.4.2 — issue #534), so
 * it is bumped by hand together with packages/wallet-native and this audit is what reports its
 * advisories. Exits with a failure status when either audit fails.
 *
 * An advisory is accepted only when no fixed release is outside the bunfig.toml cooldown (or none
 * exists) and the package is reached only through development tooling — never from a published
 * package's runtime dependencies. Each entry says when it was accepted, why, and when to remove
 * it.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const AUDITS: ReadonlyArray<{ readonly dir: string; readonly ignore: ReadonlyArray<string> }> = [
  {
    dir: ".",
    ignore: [
      // GHSA-848j-6mx2-7j84 (elliptic <= 6.6.1, no fixed release; accepted 2026-11-21): reached only
      // through two root devDependencies used as test-vector oracles — @polymarket/clob-client-v2
      // (ethers v5 > @ethersproject/signing-key, scripts/vectors/polymarket.ts) and hdkey
      // (secp256k1, scripts/vectors/qr.ts). Neither is bundled. Remove when a fix ships or both
      // oracles drop elliptic.
      "GHSA-848j-6mx2-7j84",
      // GHSA-wjh6-3hx9-jchm (vite-plus <= 1.11.1; accepted 2026-12-30): vite-plus is a
      // development-only toolchain and this repository launches it through bun/bunx in trusted
      // project checkouts, not through npm in an untrusted project. The fixed 1.12.0 release was
      // published on 2026-12-24 and is still inside bunfig.toml's seven-day cooldown, so no fixed
      // release is currently installable under the repository's own supply-chain rule. Remove this
      // entry by bumping vite-plus to 1.12.0 once that release is a week old.
      "GHSA-wjh6-3hx9-jchm",
    ],
  },
  {
    dir: "apps/harness",
    ignore: [
      // GHSA-mrhx-c7xc-m3w5 (zod 3.25.76; accepted 2026-12-03): reached only through expo >
      // @expo/cli, which declares zod ^3.25.76; the only fixed releases are zod >= 4.6.6, a new
      // major with a changed API, so an override would change @expo/cli's validation behaviour;
      // @expo/cli runs on a developer machine and validates its own config and dev-server inputs.
      // Remove when @expo/cli depends on zod >= 4.6.6.
      "GHSA-mrhx-c7xc-m3w5",
    ],
  },
];

if (import.meta.main) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  let clean = true;
  for (const audit of AUDITS) {
    process.stdout.write(`\n# ${audit.dir === "." ? "bun.lock" : `${audit.dir}/bun.lock`}\n\n`);
    const { status } = spawnSync(
      "bun",
      ["audit", ...audit.ignore.flatMap((id) => ["--ignore", id])],
      { cwd: resolve(root, audit.dir), stdio: "inherit" },
    );
    clean &&= status === 0;
  }
  process.exitCode = clean ? 0 : 1;
}
